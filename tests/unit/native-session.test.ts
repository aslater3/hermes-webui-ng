import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NativeSession } from '../../src/hermes/native-session.js';
import { HISTORY_LIMIT } from '../../src/hermes/session-rest.js';
import type { ConnectionState } from '../../src/hermes/gateway-client.js';
import type { GatewayEvent } from '../../src/hermes/protocol.js';

test('attach switches wire format with the current session authority', async t => {
  const rpc = new Rpc(); rpc.sessionAuthority = true;
  const session = new NativeSession(rpc);
  t.after(() => session.dispose());
  await session.create('work');
  assert.deepEqual(rpc.calls.find(c => c.method === 'session.create')?.params, { profile: 'work', source: 'gui' });
  await session.resume('durable', 'work');
  assert.deepEqual(rpc.calls.find(c => c.method === 'session.resume')?.params,
    { session_id: 'durable', profile: 'work', omit_messages: true });
  rpc.sessionAuthority = false;
  await session.resume('other', 'work');
  assert.deepEqual(rpc.calls.filter(c => c.method === 'session.resume').at(-1)?.params,
    { session_id: 'other', profile: 'work', source: 'webui-ng', close_on_disconnect: false, omit_messages: true });
});

class Rpc {
  sessionAuthority = false;
  state: ConnectionState = { phase: 'ready', generation: 1, attempt: 0 };
  events = new Set<(event: GatewayEvent) => void>();
  states = new Set<(state: ConnectionState) => void>();
  calls: { method: string; params: Record<string, unknown> }[] = [];
  runtime = 'live-1';
  messages = [{ role: 'user', text: 'initial' }];
  historyCount?: number;
  running = false;
  historyHook?: () => Promise<unknown>;
  call = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    this.calls.push({ method, params });
    if (method === 'session.create') return { session_id: this.runtime, stored_session_id: 'durable' };
    if (method === 'session.resume') return { session_id: this.runtime, session_key: params.session_id };
    if (method === 'session.history')
      return this.historyHook ? this.historyHook() : { messages: this.messages, ...(this.historyCount === undefined ? {} : { count: this.historyCount }) };
    if (method === 'session.activate')
      return { running: this.running, status: this.running ? 'working' : 'idle' };
    if (method === 'prompt.submit') {
      this.running = true;
      return { status: 'streaming' };
    }
    if (method === 'session.interrupt') {
      this.running = false;
      return { ok: true };
    }
    throw new Error('unsupported test method');
  };
  onEvent(fn: (event: GatewayEvent) => void) {
    this.events.add(fn);
    return () => {
      this.events.delete(fn);
    };
  }
  onState(fn: (state: ConnectionState) => void) {
    this.states.add(fn);
    fn(this.state);
    return () => {
      this.states.delete(fn);
    };
  }
  emit(type: string, session_id = this.runtime) {
    this.events.forEach((fn) => fn({ type, session_id, payload: {} }));
  }
  phase(phase: ConnectionState['phase']) {
    this.state = { phase, generation: this.state.generation + 1, attempt: 0 };
    this.states.forEach((fn) => fn(this.state));
  }
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test('creating a session sends only the keys session.create declares', async () => {
  const rpc = new Rpc();
  const session = new NativeSession(rpc);
  await session.create();
  const create = rpc.calls.find((call) => call.method === 'session.create');
  assert.ok(create, 'create() should call session.create');
  // session.create declares {profile, cols, source, cwd, cwd_explicit, messages, parent_session_id,
  // title, model, provider, reasoning_effort, fast, close_on_disconnect, hidden, room_plumbing,
  // follow_profile_config}. `omit_messages` is NOT among them, and the param models are
  // extra="forbid", so sending it is a JSON-RPC 4000 that makes every new session fail to open.
  const declared = ['profile', 'cols', 'source', 'cwd', 'cwd_explicit', 'messages', 'parent_session_id',
    'title', 'model', 'provider', 'reasoning_effort', 'fast', 'close_on_disconnect', 'hidden',
    'room_plumbing', 'follow_profile_config'];
  assert.deepEqual(Object.keys(create.params).filter((key) => !declared.includes(key)), [],
    'an undeclared key here is a hard JSON-RPC 4000');
  assert.equal(create.params.source, 'webui-ng');
  assert.equal(create.params.close_on_disconnect, false);
});

test('the transcript snapshot sends no window parameter and keeps the reported total', async () => {
  const rpc = new Rpc();
  rpc.messages = Array.from({ length: HISTORY_LIMIT * 3 }, (_, index) => ({ role: 'user', text: `m${index}` }));
  rpc.historyCount = 1086;
  const session = new NativeSession(rpc);
  await session.create();
  // session.history declares only {session_id, profile}: an extra key is refused with JSON-RPC 4000
  // and the transcript never loads, so the reply is taken whole and windowed on this side.
  assert.ok(rpc.calls.filter((call) => call.method === 'session.history')
    .every((call) => Object.keys(call.params).every((key) => ['session_id', 'profile'].includes(key))));
  assert.equal(session.state.messages.length, HISTORY_LIMIT);
  // `count` is the whole transcript, so "older" paging has an authority.
  assert.equal(session.state.totalMessages, 1086);
  session.dispose();
});

test('a reply without the total falls back to the returned window', async () => {
  const rpc = new Rpc();
  rpc.messages = Array.from({ length: 12 }, (_, index) => ({ role: 'user', text: `m${index}` }));
  const session = new NativeSession(rpc);
  await session.create();
  assert.equal(session.state.totalMessages, 12);
  session.dispose();
});

test('native durable and runtime IDs remain distinct; a fresh client resumes without local history', async () => {
  const rpc = new Rpc();
  const first = new NativeSession(rpc);
  await first.create();
  assert.equal(first.state.storedId, 'durable');
  assert.equal(first.state.runtimeId, 'live-1');
  first.dispose();
  rpc.runtime = 'live-2';
  const next = new NativeSession(rpc);
  await next.resume('durable');
  assert.equal(next.state.runtimeId, 'live-2');
  assert.deepEqual(next.state.messages, rpc.messages);
  assert.equal(rpc.calls.filter((call) => call.method === 'session.create').length, 1);
  next.dispose();
});

test('completion racing with history rehydration forces a fresh authoritative snapshot', async () => {
  const rpc = new Rpc();
  const session = new NativeSession(rpc);
  await session.create();
  let finish!: (value: unknown) => void;
  rpc.historyHook = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const recovering = session.refresh();
  await tick();
  rpc.messages = [...rpc.messages, { role: 'assistant', text: 'completed during fetch' }];
  rpc.historyHook = undefined;
  rpc.emit('message.complete');
  finish({ messages: [{ role: 'user', text: 'stale snapshot' }] });
  await recovering;
  assert.equal(session.state.messages.at(-1)?.text, 'completed during fetch');
  assert.equal(session.state.phase, 'idle');
  assert.equal(rpc.calls.filter((call) => call.method === 'session.history').length, 3);
  session.dispose();
});

test('late history from an old selection cannot contaminate a newly resumed session', async () => {
  const rpc = new Rpc();
  const session = new NativeSession(rpc);
  await session.create();
  let finish!: (value: unknown) => void;
  rpc.historyHook = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const old = session.refresh();
  const rejected = assert.rejects(old);
  await tick();
  rpc.historyHook = undefined;
  rpc.messages = [{ role: 'user', text: 'new selection' }];
  await session.resume('other-durable');
  finish({ messages: [{ role: 'user', text: 'private old selection' }] });
  await rejected;
  assert.equal(session.state.storedId, 'other-durable');
  assert.equal(session.state.messages[0]?.text, 'new selection');
  session.dispose();
});

test('reconnect resumes the durable key and never submits or creates again', async () => {
  const rpc = new Rpc();
  const session = new NativeSession(rpc);
  await session.create();
  await session.submit('test prompt');
  await assert.rejects(session.submit('double click'));
  rpc.phase('reconnecting');
  rpc.runtime = 'live-after-restart';
  rpc.running = false;
  rpc.messages.push({ role: 'assistant', text: 'finished while disconnected' });
  rpc.phase('ready');
  await tick();
  assert.equal(session.state.runtimeId, 'live-after-restart');
  assert.equal(session.state.messages.at(-1)?.text, 'finished while disconnected');
  const resume = rpc.calls.find((call) => call.method === 'session.resume');
  assert.equal(resume?.params.session_id, 'durable');
  assert.equal(rpc.calls.filter((call) => call.method === 'prompt.submit').length, 1);
  assert.equal(rpc.calls.filter((call) => call.method === 'session.create').length, 1);
  session.dispose();
});

test('settled session.info clears running after message.complete before idle cleanup', async () => {
  const rpc = new Rpc();
  const session = new NativeSession(rpc);
  await session.create();
  await session.submit('test prompt');
  rpc.messages.push({ role: 'assistant', text: 'completed before final cleanup' });
  rpc.emit('message.complete');
  await session.refresh();
  assert.equal(session.state.phase, 'running', 'completion alone is not proof the session is idle');
  rpc.running = false;
  rpc.emit('session.info');
  await tick();
  assert.equal(session.state.phase, 'idle');
  assert.equal(session.state.messages.at(-1)?.text, 'completed before final cleanup');
  assert.equal(rpc.calls.filter((call) => call.method === 'prompt.submit').length, 1);
  session.dispose();
});

test('an attach never asks the gateway to inline the transcript', async () => {
  // A large conversation's inline transcript exceeds the client's frame cap, which is reported as a
  // Gateway protocol failure for a session the gateway can still resume. refresh() loads the
  // transcript through session.history/session.activate regardless, so an attach that *has* a
  // transcript must ask for it to be omitted. session.create has none — and the gateway's create
  // contract does not declare the key at all (extra="forbid" -> JSON-RPC 4000), so there the correct
  // request is the absent flag.
  const rpc = new Rpc();
  const session = new NativeSession(rpc);
  await session.create();
  await session.resume('durable');
  const attach = rpc.calls.filter((call) => ['session.create', 'session.resume'].includes(call.method));
  assert.equal(attach.length, 2);
  const created = attach.find((call) => call.method === 'session.create');
  const resumed = attach.find((call) => call.method === 'session.resume');
  assert.equal(resumed?.params.omit_messages, true, 'session.resume inlines the transcript');
  assert.ok(created && !('omit_messages' in created.params),
    'session.create has no transcript to omit, and the gateway refuses the key with a 4000');
  session.dispose();
});

test('settled session.info invalidates a snapshot already fetching while ignoring other sessions', async () => {
  const rpc = new Rpc();
  const session = new NativeSession(rpc);
  await session.create();
  await session.submit('test prompt');
  let finish!: (value: unknown) => void;
  rpc.historyHook = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const pending = session.refresh();
  await tick();
  const before = rpc.calls.length;
  rpc.emit('session.info', 'unselected-live-session');
  assert.equal(rpc.calls.length, before);
  rpc.historyHook = undefined;
  rpc.running = false;
  rpc.messages.push({ role: 'assistant', text: 'settled while fetching' });
  rpc.emit('session.info');
  finish({ messages: [{ role: 'user', text: 'old snapshot' }] });
  await pending;
  assert.equal(session.state.phase, 'idle');
  assert.equal(session.state.messages.at(-1)?.text, 'settled while fetching');
  session.dispose();
});

test('a turn Hermes starts itself loads its prompt row instead of merging into the finished turn', async () => {
  const rpc = new Rpc();
  const session = new NativeSession(rpc);
  await session.create();
  rpc.messages.push({ role: 'assistant', text: 'I will report when the copy completes.' });
  await session.refresh();
  assert.equal(session.state.phase, 'idle');
  // A background-process notification starts a new turn: its user row is persisted before message.start.
  rpc.messages.push({ role: 'user', text: '[IMPORTANT: Background process matched watch pattern]' });
  rpc.running = true;
  rpc.emit('message.start');
  await tick(); await tick();
  assert.equal(session.state.phase, 'running');
  assert.equal(session.state.messages.at(-1)?.text, '[IMPORTANT: Background process matched watch pattern]',
    'without the prompt row the new turn\'s live steps render under the previous reply');
  session.dispose();
});
