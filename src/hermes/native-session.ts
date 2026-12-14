import { sessionId } from './session-rest.js';
import { NativeCommands } from './native-commands.js';
import { displayMessage, type DisplayMessage } from './history-message.js';
import { infoUsage, reconcileUsage, type SessionUsage } from './session-usage.js';
import { NativeSettings } from './native-settings.js';
import { agentMetadata, yoloSetParams, type AgentMetadata } from './model-catalog.js';
import { AgentActivity, inputRpc } from './agent-activity.js';
import type { ConnectionState, GatewayClient } from './gateway-client.js';
import { ClientError, record, textField, type GatewayEvent } from './protocol.js';
import { automationNoticeText, goalSummary, NOTICE_LIMIT, type AutomationNotice, type GoalSummary } from './session-automation.js';

type Transport = Pick<GatewayClient, 'call' | 'onEvent' | 'onState' | 'state'> & Partial<Pick<GatewayClient, 'requests' | 'holdForReplay' | 'releaseReplay' | 'replay' | 'sessionAuthority'>>;
export type Message = DisplayMessage;
export interface SessionState {
  phase: 'empty' | 'attaching' | 'idle' | 'running' | 'waiting' | 'unknown' | 'error';
  storedId?: string;
  runtimeId?: string;
  profile?: string;
  messages: Message[];
  streaming: string;
  deliveryUnknown: boolean;
  submitting?: boolean;
  interrupting?: boolean;
  totalMessages?: number;
  error?: ClientError;
  agent?: AgentMetadata;
  agentStarting?: boolean;
  usage?: SessionUsage;
  /** Goal/loop verdict lines and command acks Hermes sent while this view was attached (not persisted). */
  notices?: AutomationNotice[];
  /** The session's /goal from Hermes' control snapshot; undefined when unknown or unsupported. */
  goal?: GoalSummary;
}

/** ``count`` is the whole transcript even when the reply is a bounded window; older Hermes sends only the window. */
function historyTotal(history: Record<string, unknown>, returned: number): number {
  const total = history.count;
  return typeof total === 'number' && Number.isSafeInteger(total) && total >= returned ? total : returned;
}

/** Disposable view of upstream state. Nothing is written to browser or server storage. */
export class NativeSession {
  readonly activity = new AgentActivity();
  readonly settings: NativeSettings;
  readonly commands: NativeCommands;
  state: SessionState = { phase: 'empty', messages: [], streaming: '', deliveryUnknown: false };
  private epoch = 0;
  private revision = 0;
  private streamRevision = 0;
  private usageRevision = 0;
  private noticeId = 0;
  private disposed = false;
  private foreground = true;
  /** Runtime whose live events are held for replay after a reconnect. */
  private replayRuntime?: string;
  private flight?: { epoch: number; promise: Promise<void> };
  private listeners = new Set<(state: SessionState) => void>();
  private unsubscribe: (() => void)[];
  private submission?: { epoch: number };
  private interruption?: { epoch: number; promise: Promise<void> };
  private yoloFlight?: { epoch: number; enabled: boolean; promise: Promise<void> };

  constructor(private readonly gateway: Transport) {
    this.settings = new NativeSettings(gateway, {
      read: () => ({ runtimeId: this.state.runtimeId, profile: this.state.profile, starting: this.state.agentStarting,
        idle: this.foreground && !this.disposed && gateway.state.phase === 'ready' && !this.hasPeerRequest() && this.state.phase === 'idle' && !this.submission && !this.commands?.blocked, agent: this.state.agent }),
      refresh: () => this.refresh(), notify: () => this.publish({}),
    });
    this.commands = new NativeCommands(gateway, {
      read: () => ({ runtimeId: this.state.runtimeId, profile: this.state.profile,
        ready: this.foreground && !this.disposed && gateway.state.phase === 'ready',
        idle: !this.hasPeerRequest() && this.state.phase === 'idle' && !this.submission && !this.yoloFlight &&
          !this.settings.state.busy && this.settings.state.outcome !== 'unknown' && !this.settings.state.confirmation,
        running: ['running', 'waiting'].includes(this.state.phase) && !this.submission && !this.state.interrupting && !this.yoloFlight &&
          !this.settings.state.busy && this.settings.state.outcome !== 'unknown' && !this.settings.state.confirmation }),
      notify: () => this.publish({}),
      refresh: () => this.refresh(),
      submitGenerated: message => this.submitGenerated(message),
      notice: text => this.addNotice('command', text),
    });
    this.unsubscribe = [
      ...(gateway.requests ? [gateway.requests.subscribe(() => this.publish({}))] : []),
      ...(gateway.requests?.onOutcome ? [gateway.requests.onOutcome(({ request, status, label }) => {
        if (!this.foreground || request.sessionId !== this.state.runtimeId) return;
        this.activity.record({ key: `peer:${request.id}`, id: request.id, kind: request.kind === 'approval' || request.kind === 'clarify' ? request.kind : 'secret',
          status, outcome: label, prompt: request.title, command: request.kind === 'approval' ? request.detail : undefined,
          choices: [], questions: [], answered: [], blocked: false });
        // Answering is the end of the wait: never leave the composer locked on a stale 'waiting' snapshot.
        if (status === 'answered' && this.state.phase === 'waiting' && !this.hasPeerRequest()) {
          ++this.revision; this.publish({ phase: 'running' }); void this.refresh().catch(() => {});
        } else this.publish({});
      })] : []),
      gateway.onEvent((event) => this.event(event)),
      gateway.onState((connection) => this.connection(connection)),
    ];
  }
  /** Keep live descriptors, not hidden transcripts, while the operator views another conversation. */
  setForeground(value: boolean): void {
    if (value !== this.foreground) { ++this.revision; ++this.usageRevision; }
    this.foreground = value;
    if (!value) { this.commands.reset(true); this.settings.reset(); this.publish({ messages: [], streaming: '', usage: undefined }); }
  }
  dismissNotice(id: number): void {
    this.publish({ notices: (this.state.notices ?? []).filter(notice => notice.id !== id) });
  }
  private addNotice(kind: AutomationNotice['kind'], text: string): void {
    const notices = [...(this.state.notices ?? []), { id: ++this.noticeId, kind, text }].slice(-NOTICE_LIMIT);
    this.publish({ notices });
  }
  /** Seed the goal strip. Older Hermes lacks session.control.read: the strip just stays hidden. */
  private async readControl(epoch: number, runtimeId: string): Promise<void> {
    try {
      const result = record(await this.gateway.call('session.control.read', { session_id: runtimeId }));
      if (epoch !== this.epoch || this.state.runtimeId !== runtimeId) return;
      const goal = goalSummary(result.control);
      if (goal !== undefined) this.publish({ goal: goal ?? undefined });
    } catch { /* optional capability */ }
  }
  subscribe(listener: (state: SessionState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private publish(patch: Partial<SessionState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }
  private hasPeerRequest(): boolean { return this.gateway.requests?.getSnapshot().some(row => row.sessionId === this.state.runtimeId) ?? false; }
  private valid(epoch: number): void {
    if (this.disposed || epoch !== this.epoch || this.gateway.state.phase !== 'ready')
      throw new ClientError('disconnected', 'Session selection or connection changed');
  }
  private connection(connection: ConnectionState): void {
    if (connection.phase !== 'ready') {
      // Remember the live runtime so its missed events can be replayed once it is re-attached.
      if (this.state.runtimeId && !this.replayRuntime) { this.replayRuntime = this.state.runtimeId; this.gateway.holdForReplay?.(this.state.runtimeId); }
      this.commands.reset(true);
      this.settings.reset();
      this.activity.disconnect();
      ++this.epoch;
      this.flight = undefined; this.yoloFlight = undefined;
      if (this.state.storedId) this.publish({ phase: 'unknown', runtimeId: undefined, agentStarting: undefined, usage: undefined,
        deliveryUnknown: this.state.deliveryUnknown || !!this.submission, submitting: false, interrupting: false });
      this.submission = undefined; this.interruption = undefined;
    } else if (this.state.storedId) {
      void this.attach('session.resume', this.state.storedId, this.state.profile, true).catch(() => {});
    }
  }
  async create(profile?: string): Promise<void> {
    await this.attach('session.create', undefined, profile);
  }
  async resume(storedId: string, profile?: string): Promise<void> {
    if (!storedId.trim()) throw new ClientError('protocol', 'A durable Hermes session key is required');
    await this.attach('session.resume', storedId, profile);
  }
  private async attach(method: string, storedId?: string, profile?: string, reconnect = false): Promise<void> {
    const epoch = ++this.epoch;
    this.commands.reset(reconnect);
    this.settings.reset();
    if (!reconnect) this.activity.reset();
    this.flight = undefined; this.yoloFlight = undefined;
    this.submission = undefined; this.interruption = undefined;
    this.publish({
      phase: 'attaching',
      agent: undefined, agentStarting: undefined, usage: undefined,
      storedId,
      profile,
      runtimeId: undefined,
      messages: [],
      streaming: '',
      error: undefined,
      deliveryUnknown: reconnect && this.state.deliveryUnknown,
      submitting: false, interrupting: false, totalMessages: 0,
      ...(reconnect ? {} : { notices: [], goal: undefined }),
    });
    try {
      this.valid(epoch);
      const result = record(
        await this.gateway.call(method, {
          ...(storedId ? { session_id: storedId } : {}),
          ...(profile ? { profile } : {}),
          // Authority owns retention. Legacy sessions need the explicit disconnect policy.
          ...(this.gateway.sessionAuthority
            ? (method === 'session.create' ? { source: 'gui' } : {})
            : { source: 'webui-ng', close_on_disconnect: false }),
          // The transcript is loaded by refresh() (session.history + session.activate); inlining it in
          // the attach reply duplicates that transfer and, for a large conversation, produces a frame
          // bigger than the client accepts, which surfaces as a Gateway protocol failure for a session
          // the gateway can resume. Measured: a 4.5 MB attach reply for a 331-message session.
          //
          // Only the methods that actually have a transcript to omit declare this key: session.resume
          // and session.activate accept it, session.create does not. The param models are
          // extra="forbid", so sending it on create is a hard JSON-RPC 4000 ("invalid params for
          // session.create: omit_messages: Extra inputs are not permitted") and every new session
          // fails to open. A brand-new session has no transcript, so the flag is a no-op there anyway.
          ...(storedId ? { omit_messages: true } : {}),
        }),
      );
      this.valid(epoch);
      const runtimeId = textField(result, 'session_id');
      const key = result.stored_session_id ?? result.session_key ?? result.resumed ?? storedId;
      if (typeof key !== 'string' || !key)
        throw new ClientError('protocol', 'Hermes omitted the durable session key');
      const info = typeof result.info === 'object' && result.info !== null ? record(result.info) : {};
      this.publish({ runtimeId, storedId: key, usage: this.foreground ? infoUsage(info) : undefined, agent: agentMetadata(info), agentStarting: info.lazy === true, profile: typeof info.profile_name === 'string' ? info.profile_name : profile });
      const held = this.replayRuntime; this.replayRuntime = undefined;
      if (reconnect && held) {
        if (held === runtimeId) {
          // Same live runtime: deliver what streamed while disconnected before reconciling the snapshot.
          const outcome = await this.gateway.replay?.(runtimeId).catch(() => 'gap' as const);
          this.valid(epoch);
          if (outcome === 'gap') { this.activity.missed(); this.publish({}); }
        } else this.gateway.releaseReplay?.(held);
      } else if (held) this.gateway.releaseReplay?.(held);
      void this.readControl(epoch, runtimeId);
      await this.refresh();
    } catch (error) {
      this.failure(epoch, error);
      throw error;
    }
  }
  private failure(epoch: number, error: unknown): void {
    if (epoch !== this.epoch || this.disposed) return;
    const safe =
      error instanceof ClientError ? error : new ClientError('protocol', 'Session recovery failed');
    this.publish({ phase: 'error', error: safe, usage: undefined });
  }
  refresh(): Promise<void> {
    const epoch = this.epoch;
    if (this.flight?.epoch === epoch) return this.flight.promise;
    const promise = this.reconcile(epoch)
      .catch((error: unknown) => {
        this.failure(epoch, error);
        throw error;
      })
      .finally(() => {
        if (this.flight?.epoch === epoch) this.flight = undefined;
      });
    this.flight = { epoch, promise };
    return promise;
  }
  private async reconcile(epoch: number): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt++) {
      this.valid(epoch);
      const runtimeId = this.state.runtimeId;
      if (!runtimeId) throw new ClientError('disconnected', 'No attached native session');
      const revision = this.revision;
      const streamRevision = this.streamRevision;
      const usageRevision = this.usageRevision;
      // Hermes' `session.history` declares only {session_id, profile} and rejects an unknown
      // parameter with JSON-RPC 4000, so the reply cannot be bounded on the wire — it is the whole
      // lineage. The rendered window is bounded on this side by the slice below, and "older" pages
      // continue from the offset the REST paging below reports.
      const [rawHistory, rawLive] = await Promise.all([
        this.foreground ? this.gateway.call('session.history', { session_id: runtimeId }) : Promise.resolve({ messages: [] }),
        this.gateway.call('session.activate', { session_id: runtimeId, omit_messages: true }),
      ]);
      this.valid(epoch);
      // Completion can race BOTH snapshot RPCs. Retry rather than publishing stale history.
      if (revision !== this.revision) continue;
      const history = record(rawHistory);
      const live = record(rawLive);
      if (!Array.isArray(history.messages) || typeof live.running !== 'boolean')
        throw new ClientError('protocol', 'Unsupported native session snapshot');
      const messages = history.messages.slice(-100).flatMap((item: unknown): Message[] => {
        const message = displayMessage(item, 'native');
        return message ? [message] : [];
      });
      const inflight =
        typeof live.inflight === 'object' && live.inflight !== null ? record(live.inflight) : {};
      const streaming = live.running
        ? streamRevision !== this.streamRevision
          ? this.state.streaming
          : typeof inflight.assistant === 'string'
            ? inflight.assistant.slice(-131072)
            : ''
        : '';
      const reportedKey = live.stored_session_id ?? (live.info && typeof live.info === 'object' && !Array.isArray(live.info)
        ? record(live.info).stored_session_id : undefined);
      if (reportedKey !== undefined && typeof reportedKey !== 'string')
        throw new ClientError('protocol', 'Hermes returned an invalid durable session identifier');
      this.activity.snapshot(live);
      if (this.foreground && this.gateway.sessionAuthority && Array.isArray(live.prompts)) {
        for (const prompt of live.prompts) this.gateway.requests?.prompt(runtimeId, prompt);
      }
      if (this.foreground) this.gateway.requests?.hydrate(live.open_requests, runtimeId);
      this.publish({
        // Compression can rotate the durable key without replacing the live runtime.
        storedId: reportedKey ? sessionId(reportedKey) : this.state.storedId,
        messages: this.foreground ? messages : [],
        // A usage ticker must not invalidate/retry the entire transcript snapshot.
        // Preserve a newer event while a slower history/activate pair is in flight, and reject
        // Hermes' transient post-turn zero counters within the same attached runtime.
        usage: !this.foreground ? undefined : usageRevision === this.usageRevision ? reconcileUsage(this.state.usage, infoUsage(live.info)) : this.state.usage,
        totalMessages: historyTotal(history, history.messages.length),
        agent: { ...this.state.agent, ...agentMetadata(live.info) },
        agentStarting: live.status === 'starting' || (live.info !== null && typeof live.info === 'object' && !Array.isArray(live.info) && record(live.info).lazy === true),
        streaming: this.foreground ? streaming : '',
        error: undefined,
        phase: this.hasPeerRequest() || live.status === 'waiting' || this.activity.state.inputs.some(input => ['pending', 'sending'].includes(input.status)) ? 'waiting' : live.running || this.submission ? 'running' : 'idle',
      });
      return;
    }
    throw new ClientError('timeout', 'Session changed repeatedly during recovery; refresh required');
  }
  private event(event: GatewayEvent): void {
    if (!this.state.runtimeId || event.session_id !== this.state.runtimeId) return;
    if (this.foreground && ['session.usage', 'session.info', 'message.complete'].includes(event.type)) {
      const payload = event.payload;
      if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'usage' in payload) {
        ++this.usageRevision;
        this.publish({ usage: reconcileUsage(this.state.usage, infoUsage(payload)) });
      }
    }
    if (this.activity.receive(event)) this.publish({});
    const notice = automationNoticeText(event);
    if (notice) this.addNotice(notice.kind, notice.text);
    if (event.type === 'session.control.update') {
      const payload = event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload) ? record(event.payload) : {};
      const goal = goalSummary(payload.control);
      if (goal !== undefined) this.publish({ goal: goal ?? undefined });
    }
    // New agent activity means the turn moved on; a 'waiting' phase with no open request is stale.
    if (this.state.phase === 'waiting' && !this.hasPeerRequest() &&
        ['reasoning.delta', 'message.delta', 'tool.start', 'tool.progress', 'tool.complete'].includes(event.type) &&
        !this.activity.state.inputs.some(input => ['pending', 'sending'].includes(input.status))) {
      ++this.revision; this.publish({ phase: 'running' }); void this.refresh().catch(() => {});
    }
    if (event.type === 'message.delta') {
      if (!this.foreground) return;
      const payload = record(event.payload);
      if (typeof payload.text === 'string') {
        ++this.streamRevision;
        this.publish({ streaming: (this.state.streaming + payload.text).slice(-131072) });
      }
    } else if (event.type === 'message.start') {
      ++this.revision;
      this.publish({ phase: 'running', streaming: '' });
      // A turn Hermes starts itself (background-process notification, queued prompt, goal continuation) has a
      // prompt row this client has not loaded. Without it the live steps merge into the previous turn, so its
      // finished reply looks like it is still working. The user row is persisted before the turn starts.
      void this.refresh().catch(() => {});
    } else if (
      // Completion precedes upstream cleanup; settled session.info must invalidate the
      // current snapshot too. Do not guess idle from message.complete alone.
      ['message.complete', 'session.info', 'error', 'session.interrupted'].includes(event.type) ||
      // LEGACY `.request|.expire` (fixture-only, see agent-activity.ts receive); request.cancel is the live withdrawal.
      event.type.endsWith('.request') || event.type.endsWith('.expire') || event.type === 'request.cancel'
    ) {
      ++this.revision;
      void this.refresh().catch(() => {});
    }
  }
  async submit(text: string): Promise<void> { return this.submitText(text, false); }
  /** Native command-generated prompts use Hermes' own busy-input policy. When a turn is already
   * running, do not reset streaming/phase locally: prompt.submit decides queue/steer/interrupt and
   * the authoritative snapshot reconciles the result. */
  private async submitGenerated(text: string): Promise<void> {
    if (this.state.phase === 'idle') return this.submitText(text, true);
    if (!this.foreground || !['running', 'waiting'].includes(this.state.phase) || this.settings.state.busy ||
        this.settings.state.outcome === 'unknown' || this.settings.state.confirmation || this.submission ||
        this.state.interrupting || !this.state.runtimeId || !text.trim() || text.length > 1048576)
      throw new ClientError('protocol', 'The native session cannot accept this generated command prompt right now');
    const epoch = this.epoch, submission = { epoch }; this.submission = submission;
    this.publish({ error: undefined, deliveryUnknown: false, submitting: true });
    try {
      await this.gateway.call('prompt.submit', { session_id: this.state.runtimeId, text });
      this.valid(epoch);
      if (this.submission === submission) this.submission = undefined;
      this.publish({ submitting: false });
      await this.refresh();
    } catch (error) {
      if (epoch === this.epoch) {
        this.submission = undefined;
        this.publish({ submitting: false, deliveryUnknown: !(error instanceof ClientError && error.kind === 'rpc') });
      }
      throw error;
    }
  }
  private async submitText(text: string, nativeCommand: boolean): Promise<void> {
    if (this.hasPeerRequest() || !this.foreground || this.state.phase !== 'idle' || (!nativeCommand && this.commands.blocked) || this.settings.state.busy || this.settings.state.outcome === 'unknown' || this.settings.state.confirmation || this.submission || !this.state.runtimeId || !text.trim() || text.length > (nativeCommand ? 1048576 : 32768))
      throw new ClientError('protocol', 'Wait for an idle native session before submitting');
    const epoch = this.epoch;
    this.settings.cancelConfirmation();
    const submission = { epoch }; this.submission = submission; ++this.revision;
    this.publish({ phase: 'running', streaming: '', error: undefined, deliveryUnknown: false, submitting: true });
    try {
      await this.gateway.call('prompt.submit', { session_id: this.state.runtimeId, text });
      this.valid(epoch);
      if (this.submission === submission) this.submission = undefined;
      this.publish({ submitting: false });
      await this.refresh();
    } catch (error) {
      if (epoch === this.epoch) {
        this.submission = undefined;
        this.publish({ submitting: false, deliveryUnknown: !(error instanceof ClientError && error.kind === 'rpc') });
        this.failure(epoch, error);
      }
      throw error;
    }
  }
  interrupt(): Promise<void> {
    const epoch = this.epoch;
    if (this.interruption?.epoch === epoch) return this.interruption.promise;
    if (!this.foreground || !this.state.runtimeId || !['running', 'waiting'].includes(this.state.phase) || this.state.submitting)
      return Promise.reject(new ClientError('protocol', 'No running native turn can be interrupted yet'));
    const runtimeId = this.state.runtimeId;
    this.publish({ interrupting: true });
    const promise = (async () => {
      this.valid(epoch);
      await this.gateway.call('session.interrupt', { session_id: runtimeId });
      this.valid(epoch);
      await this.refresh();
    })().finally(() => {
      if (this.interruption?.epoch === epoch) this.interruption = undefined;
      if (this.epoch === epoch) this.publish({ interrupting: false });
    });
    this.interruption = { epoch, promise }; return promise;
  }
  /** Session-only approval bypass. Explicit deny rules and Hermes hardline blocks remain authoritative upstream. */
  setYolo(enabled: boolean): Promise<void> {
    const epoch = this.epoch;
    if (this.yoloFlight?.epoch === epoch) {
      if (this.yoloFlight.enabled === enabled) return this.yoloFlight.promise;
      return Promise.reject(new ClientError('protocol', 'Wait for the current YOLO change to finish'));
    }
    const promise = (async () => {
      this.valid(epoch);
      const runtimeId = this.state.runtimeId;
      if (!this.foreground || !runtimeId || !['idle', 'waiting'].includes(this.state.phase) || this.state.interrupting || this.state.submitting || this.commands.blocked || this.settings.state.busy)
        throw new ClientError('protocol', 'YOLO can be changed only for the selected idle or approval-waiting conversation');
      const raw = record(await this.gateway.call('config.set', yoloSetParams(runtimeId, this.state.profile, enabled)));
      this.valid(epoch);
      if (raw.key !== 'yolo' || raw.value !== (enabled ? '1' : '0') || (raw.scope !== undefined && raw.scope !== 'session'))
        throw new ClientError('protocol', 'Hermes did not confirm the session YOLO setting');
      ++this.revision;
      await this.refresh(); this.valid(epoch);
      if (enabled && this.state.agent?.yolo !== true)
        throw new ClientError('timeout', 'Hermes acknowledged YOLO but the native session snapshot did not enable it');
      if (!enabled && this.state.agent?.yolo === true)
        throw new ClientError('protocol', 'YOLO remains active because Hermes has a broader approval bypass enabled');
    })().finally(() => {
      if (this.yoloFlight?.epoch === epoch && this.yoloFlight.enabled === enabled) this.yoloFlight = undefined;
    });
    this.yoloFlight = { epoch, enabled, promise }; return promise;
  }
  /** Enable session YOLO deliberately, then approve the exact request once. Nothing is replayed on uncertainty. */
  async enableYoloAndApprove(key: string): Promise<void> {
    const before = this.activity.state.inputs.find(input => input.key === key);
    if (!before || before.kind !== 'approval' || before.status !== 'pending' || before.blocked || !before.choices.includes('once'))
      throw new ClientError('protocol', 'No YOLO-eligible approval request is pending');
    await this.setYolo(true);
    const current = this.activity.state.inputs.find(input => input.key === key);
    if (!current || current.kind !== 'approval' || current.status !== 'pending' || current.blocked || !current.choices.includes('once'))
      throw new ClientError('protocol', 'The approval expired while YOLO was being enabled');
    await this.respond(key, 'once');
  }
  /** The active request and session generation authorise one deliberate response, never a replay. */
  async respond(key: string, value: string, questionId?: string): Promise<void> {
    const epoch = this.epoch;
    this.valid(epoch);
    if (!this.foreground) throw new ClientError('disconnected', 'Select this conversation before answering its request');
    const runtimeId = this.state.runtimeId;
    const input = this.activity.state.inputs.find((p) => p.key === key);
    if (!runtimeId || !input || this.state.interrupting)
      throw new ClientError('disconnected', 'No active agent request');
    const rpc = inputRpc(input, { value, questionId }, runtimeId);
    value = '';
    this.activity.status(key, 'sending'); ++this.revision; this.publish({});
    try {
      const pending = this.gateway.call(rpc.method, rpc.params);
      for (const field of ['password', 'value', 'answer']) delete rpc.params[field];
      const result = await pending;
      this.valid(epoch);
      this.activity.result(key, result, questionId);
      ++this.revision; this.publish({});
      await this.refresh();
    } catch (error) {
      if (epoch === this.epoch && !this.disposed) {
        const current = this.activity.state.inputs.find((p) => p.key === key);
        if (current?.status === 'sending') this.activity.status(key,
          error instanceof ClientError && error.rpcCode === -32601 ? 'unsupported' :
          error instanceof ClientError && error.rpcCode === 4009 ? 'expired' : 'unknown');
        this.publish({});
      }
      throw error instanceof ClientError ? error : new ClientError('protocol', 'Agent response failed');
    } finally {
      for (const field of ['password', 'value', 'answer']) delete rpc.params[field];
    }
  }
  dispose(): void {
    this.disposed = true;
    if (this.replayRuntime) { this.gateway.releaseReplay?.(this.replayRuntime); this.replayRuntime = undefined; }
    this.state = { ...this.state, usage: undefined };
    this.commands.reset();
    this.settings.reset();
    this.activity.reset();
    ++this.epoch;
    this.yoloFlight = undefined;
    this.unsubscribe.forEach((unsubscribe) => unsubscribe());
    this.listeners.clear();
  }
}