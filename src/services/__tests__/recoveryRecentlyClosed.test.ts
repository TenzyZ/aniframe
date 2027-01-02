import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const order: string[] = [];
let nativeActive = true;
const nativeRecoveryCheckpoint = vi.fn(async (..._args: unknown[]) => {
  order.push('checkpoint');
  return {};
});
const invoke = vi.fn(async (command: string, ..._args: unknown[]) => {
  order.push(command);
  return [] as unknown;
});

vi.mock('../../utils/nativeEngineBridge', () => ({
  isNativeCanvasActive: () => nativeActive,
  nativeRecoveryCheckpoint: (...args: unknown[]) => nativeRecoveryCheckpoint(...args),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: (command: string, ...args: unknown[]) => invoke(command, ...args) }));

const service = async () => (await import('../recoveryService')).recoveryService;
const steps = () => order.filter((step) => step !== 'recovery_append_wal_entry');

describe('closing an unsaved canvas', () => {
  const g = globalThis as any;
  let hadWindow = false;

  beforeEach(() => {
    hadWindow = 'window' in g;
    if (!hadWindow) g.window = {};
    g.window.__TAURI_INTERNALS__ = {};
    vi.useFakeTimers();
    nativeActive = true;
    order.length = 0;
    invoke.mockClear();
    nativeRecoveryCheckpoint.mockClear();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete g.window.__TAURI_INTERNALS__;
    if (!hadWindow) delete g.window;
  });

  it('writes the canvas as it is, then copies its session without closing it', async () => {
    const recovery = await service();
    await recovery.initSession('doc-a', () => null);
    order.length = 0;

    await recovery.retainSession('doc-a');

    expect(steps()).toEqual(['checkpoint', 'recovery_retain_session']);
    expect(nativeRecoveryCheckpoint.mock.calls[0].slice(0, 2)).toEqual(['doc-a', 'doc-a']);
    expect(invoke).toHaveBeenCalledWith('recovery_retain_session', { sessionId: 'doc-a' });
    expect(recovery.getCurrentSessionId()).toBe('doc-a');
  });

  it.each(['retain', 'close'])('leaves the tab in view alone when a background canvas is %sd', async (how) => {
    const recovery = await service();
    const a = `view-${how}`;
    await recovery.initSession(a, () => null);
    recovery.setDrawingActive(false);
    recovery.notifyExternalEdit(a);
    recovery.logLayerMutation(a, 'update', [], undefined);
    order.length = 0;

    if (how === 'retain') await recovery.retainSession('background');
    await recovery.closeSession('background');
    await vi.advanceTimersByTimeAsync(500);

    // Its queued layer change is still journaled and it still has something to checkpoint.
    expect(order).toContain('recovery_append_wal_entry');
    expect(recovery.getCurrentSessionId()).toBe(a);
    nativeRecoveryCheckpoint.mockClear();
    expect(await recovery.checkpointIfSafe(a)).toBe(true);
    expect(nativeRecoveryCheckpoint.mock.calls[0][0]).toBe(a);
  });

  it('forgets the pending work of the session that really closes', async () => {
    const recovery = await service();
    await recovery.initSession('doc-own', () => null);
    recovery.setDrawingActive(false);
    recovery.notifyExternalEdit('doc-own');

    await recovery.closeSession('doc-own');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(invoke).toHaveBeenCalledWith('recovery_close_session', { sessionId: 'doc-own' });
    expect(recovery.getCurrentSessionId()).toBeNull();
    expect(nativeRecoveryCheckpoint).not.toHaveBeenCalled();
  });

  it.each(['snapshot', 'copy'])('fails, keeping the pending work, when the %s cannot be written', async (which) => {
    const recovery = await service();
    const id = `fails-${which}`;
    await recovery.initSession(id, () => null);
    recovery.setDrawingActive(false);
    recovery.notifyExternalEdit(id);
    if (which === 'snapshot') nativeRecoveryCheckpoint.mockRejectedValueOnce(new Error('disk full'));
    else invoke.mockImplementationOnce(async () => Promise.reject(new Error('disk full')));

    await expect(recovery.retainSession(id)).rejects.toThrow('disk full');

    expect(invoke).not.toHaveBeenCalledWith('recovery_close_session', expect.anything());
    expect(await recovery.checkpointIfSafe(id)).toBe(true);
  });

  it('fails when the write does not finish', async () => {
    const recovery = await service();
    nativeRecoveryCheckpoint.mockImplementationOnce(() => new Promise(() => {}));
    const kept = expect(recovery.retainSession('doc-stuck')).rejects.toThrow(/too long/);
    await vi.advanceTimersByTimeAsync(30_000);
    await kept;
    expect(invoke).not.toHaveBeenCalledWith('recovery_retain_session', expect.anything());
  });

  it.each([
    // The canvas stays open, so the late copy goes.
    [true, [['recovery_close_session', { sessionId: 'closed-9-late' }]]],
    // Without the engine the close went on, and the copy is all that is left.
    [false, []],
  ])('handles a copy that arrives after the time limit (native %s)', async (native, discarded) => {
    const recovery = await service();
    nativeActive = native;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let arrive!: (copy: string) => void;
    invoke.mockImplementationOnce(() => new Promise<string>((resolve) => (arrive = resolve)));
    const attempt = recovery.retainSession('late').catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(30_000);
    await attempt;

    arrive('closed-9-late');
    await vi.advanceTimersByTimeAsync(0);

    expect(invoke.mock.calls.filter(([command]) => command === 'recovery_close_session')).toEqual(discarded);
  });

  it('never blocks a canvas the native engine does not hold', async () => {
    const recovery = await service();
    nativeActive = false;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    invoke.mockImplementationOnce(async () => Promise.reject(new Error('no recovery data')));
    await expect(recovery.retainSession('doc-web')).resolves.toBeNull();
    expect(nativeRecoveryCheckpoint).not.toHaveBeenCalled();
  });

  it('lists what was closed', async () => {
    const recovery = await service();
    const closed = [{ session_id: 'closed-1-doc-a', timestamp: 1, pid: 0, has_thumbnail: false }];
    invoke.mockResolvedValueOnce(closed);
    expect(await recovery.listClosedSessions()).toEqual(closed);
    expect(invoke).toHaveBeenCalledWith('recovery_list_closed_sessions');
  });
});
