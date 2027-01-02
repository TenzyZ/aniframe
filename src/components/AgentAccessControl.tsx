import { useCallback, useEffect, useRef, useState } from 'react';
import { Bot } from 'lucide-react';
import { useI18n } from '../i18n';
import { useDocumentStore } from '../stores';
import { isTauriEnvironment } from '../utils/tauriEnv';
import { mcpSession, useMcpSessionStore, type McpSessionState } from '../services/mcp/mcpSession';
import {
  mcpClientConnect,
  mcpClientsStatus,
  type McpClientId,
  type McpClientStatus,
} from '../services/mcp/mcpClients';
import { recoveryService } from '../services/recoveryService';
import { ToggleSwitch } from './ui';

export interface AgentAccessPanelProps {
  state: McpSessionState;
  /** Name of the active document, or null when none is open. */
  activeDocName: string | null;
  onStart: () => void;
  onStartNew?: () => void;
  onStop: () => void;
  /** Turns the permanent connection on or off. */
  onKeepConnected?: (enabled: boolean) => void;
  /** Gives a permanent connection turned on earlier access to files. */
  onAllowFileAccess?: () => void;
  /** Lets agents see and use the pictures in the References panel, or stops that. */
  onShareReferences?: (allowed: boolean) => void;
  /** Lets agents place or copy pictures directly into the drawing, or keeps them drawing by hand. */
  onAllowPictures?: (allowed: boolean) => void;
  /** Turns "Follow agent" on or off. */
  onFollow?: (on: boolean) => void;
  /** Ends the pause after the artist moved the view or drew. */
  onFollowAgain?: () => void;
  /** Turns "Show strokes as they are drawn" on or off. */
  onLive?: (on: boolean) => void;
  panelRef?: React.RefObject<HTMLDivElement | null>;
  onClose: () => void;
}

function CopyField({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const { t } = useI18n();
  const [revealed, setRevealed] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);
  const shown = secret && !revealed ? '•'.repeat(Math.min(24, value.length)) : value;
  const copy = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    const write = navigator.clipboard?.writeText(value);
    if (!write) {
      setCopyState('failed');
      return;
    }
    void write
      .then(() => {
        setCopyState('copied');
        timerRef.current = setTimeout(() => setCopyState('idle'), 1500);
      })
      .catch(() => {
        setCopyState('failed');
      });
  };
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[11px] text-ui-muted">{label}</span>
      <div className="flex items-center gap-1">
        <code
          data-testid={secret ? 'agent-access-token' : 'agent-access-url'}
          className="flex-1 min-w-0 truncate rounded-ui-xs bg-ui-control px-1.5 py-1 font-ui-mono text-[11px] select-all"
        >
          {shown}
        </code>
        {secret && (
          <button
            type="button"
            aria-pressed={revealed}
            onClick={() => setRevealed((v) => !v)}
            className="min-h-6 px-2 rounded-ui-xs text-[11px] text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
          >
            {revealed ? t('Hide') : t('Show')}
          </button>
        )}
        <button
          type="button"
          onClick={copy}
          className="min-h-6 px-2 rounded-ui-xs text-[11px] text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
        >
          {copyState === 'copied' ? t('Copied') : t('Copy')}
        </button>
      </div>
      <span role="status" className={copyState === 'failed' ? 'text-[11px] text-ui-warning' : 'sr-only'}>
        {copyState === 'failed' ? t('Could not copy') : copyState === 'copied' ? t('Copied') : null}
      </span>
    </div>
  );
}

function HttpSetup({ url, token }: { url: string; token: string }) {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState<string | null>(null);
  const copy = async () => {
    try {
      const aniframe = { type: 'http', url, headers: { Authorization: `Bearer ${token}` } };
      await navigator.clipboard.writeText(JSON.stringify({ mcpServers: { aniframe } }, null, 2));
      setFeedback(t('Copied'));
    } catch {
      setFeedback(t('Could not copy. Use the address and token below.'));
    }
  };
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-ui-muted">{t('This setup includes your token. Use it in private MCP settings, not in chat or as a terminal command.')}</p>
      <p className="text-ui-warning">{t('It is temporary: it stops working when access ends. For a permanent setup, stop this access and turn on "Keep agents connected".')}</p>
      <button type="button" onClick={copy}
        className="min-h-7 py-1 px-2.5 rounded-ui-sm border border-ui-accent-border text-ui-accent hover:bg-ui-control-hover cursor-pointer">
        {t('Copy HTTP setup')}
      </button>
      <span role="status" className={feedback ? 'text-ui-muted' : 'sr-only'}>{feedback}</span>
    </div>
  );
}

/** Double quotes work in PowerShell, cmd and Unix shells; "--" is quoted because PowerShell drops a bare one. */
export function linkSetups({ command, args }: { command: string; args: string[] }) {
  const run = `"--" "${command}" ${args.join(' ')}`;
  return {
    devin: `devin mcp add --scope user aniframe ${run}`,
    claude: `claude mcp add --scope user aniframe ${run}`,
    codex: `codex mcp add aniframe ${run}`,
    json: JSON.stringify({ mcpServers: { aniframe: { command, args } } }, null, 2),
  };
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface AiAppListProps {
  apps: McpClientStatus[];
  /** The app being set up right now. */
  connecting: McpClientId | null;
  failed: { id: McpClientId; error: string } | null;
  /** The app that was just set up. */
  connected: McpClientId | null;
  onConnect: (id: McpClientId) => void;
}

/** One row for each AI app found on this computer. */
export function AiAppList({ apps, connecting, failed, connected, onConnect }: AiAppListProps) {
  const { t } = useI18n();
  const installed = apps.filter((app) => app.installed);
  if (installed.length === 0) return null;
  const done = installed.find((app) => app.id === connected);
  return (
    <div className="flex flex-col gap-1 border-t border-ui-subtle pt-2">
      <span className="font-medium">{t('Your AI apps')}</span>
      <ul className="flex flex-col gap-1">
        {installed.map((app) => (
          <li key={app.id} data-testid={`agent-app-${app.id}`} className="flex flex-col gap-0.5">
            <div className="flex min-h-7 items-center justify-between gap-2">
              <span id={`agent-app-name-${app.id}`}>{app.name}</span>
              {app.state === 'connected' && connecting !== app.id ? (
                <span className="text-ui-muted">{t('Connected')}</span>
              ) : (
                <button
                  type="button"
                  aria-describedby={`agent-app-name-${app.id}`}
                  disabled={connecting !== null}
                  onClick={() => onConnect(app.id)}
                  className="min-h-7 min-w-24 px-2 rounded-ui-sm border border-ui-accent-border text-ui-accent hover:bg-ui-control-hover cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                >
                  {connecting === app.id
                    ? t('Connecting...')
                    : app.state === 'outdated'
                      ? t('Update')
                      : t('Connect')}
                </button>
              )}
            </div>
            {failed?.id === app.id && (
              <p role="alert" className="text-ui-warning break-words">
                {t('Could not connect: {error}', { error: failed.error })}
              </p>
            )}
          </li>
        ))}
      </ul>
      <p role="status" className={done ? 'text-ui-muted' : 'sr-only'}>
        {done ? t('Start a new chat in {app} to use it.', { app: done.name }) : null}
      </p>
    </div>
  );
}

/** Reads which AI apps are set up each time the panel shows them, and sets them up on request. */
function AiApps() {
  const { t } = useI18n();
  const [apps, setApps] = useState<McpClientStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<McpClientId | null>(null);
  const [failed, setFailed] = useState<AiAppListProps['failed']>(null);
  const [connected, setConnected] = useState<McpClientId | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    return mcpClientsStatus()
      .then(setApps, (e: unknown) => setLoadError(errorText(e)))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const connect = async (id: McpClientId) => {
    setConnecting(id);
    setFailed(null);
    setConnected(null);
    try {
      const next = await mcpClientConnect(id);
      setApps((list) => list.map((app) => (app.id === id ? next : app)));
      setConnected(id);
    } catch (e) {
      setFailed({ id, error: errorText(e) });
      // An old entry may already have been removed.
      await load();
    } finally {
      setConnecting(null);
    }
  };

  if (loading && apps.length === 0) {
    return (
      <p role="status" className="border-t border-ui-subtle pt-2 text-ui-muted">
        {t('Checking installed AI apps...')}
      </p>
    );
  }
  if (loadError) {
    return (
      <div className="flex flex-col gap-1.5 border-t border-ui-subtle pt-2">
        <p role="alert" className="text-ui-warning break-words">
          {t('Could not check your AI apps: {error}', { error: loadError })}
        </p>
        <button
          type="button"
          onClick={() => void load()}
          className="self-start min-h-6 px-2 rounded-ui-xs border border-ui-default text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
        >
          {t('Retry')}
        </button>
      </div>
    );
  }
  return (
    <AiAppList
      apps={apps}
      connecting={connecting}
      failed={failed}
      connected={connected}
      onConnect={(id) => void connect(id)}
    />
  );
}

/** The manual way to register the permanent connection, for any AI app. */
function LinkSetup({ command }: { command: { command: string; args: string[] } }) {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState<string | null>(null);
  const setups = linkSetups(command);
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(t('Copied'));
    } catch {
      setFeedback(t('Could not copy. Use the command below.'));
    }
  };
  const buttonClass =
    'min-h-7 py-1 px-2.5 rounded-ui-sm border border-ui-accent-border text-ui-accent hover:bg-ui-control-hover cursor-pointer';
  return (
    <details className="border-t border-ui-subtle pt-2">
      <summary className="cursor-pointer font-medium min-h-6 flex items-center">{t('Set up another app by hand')}</summary>
      <div className="flex flex-col gap-1.5 pt-1.5">
        <p className="text-ui-muted">
          {t('For Devin, Claude Code or Codex, paste the copied line in a terminal. For other apps, add the copied text to their MCP settings.')}
        </p>
        <button type="button" className={buttonClass} onClick={() => void copy(setups.devin)}>{t('Copy for Devin')}</button>
        <button type="button" className={buttonClass} onClick={() => void copy(setups.claude)}>{t('Copy for Claude Code')}</button>
        <button type="button" className={buttonClass} onClick={() => void copy(setups.codex)}>{t('Copy for Codex')}</button>
        <button type="button" className={buttonClass} onClick={() => void copy(setups.json)}>{t('Copy MCP settings')}</button>
        <span role="status" className={feedback ? 'text-ui-muted' : 'sr-only'}>{feedback}</span>
        <code data-testid="agent-link-command" className="block break-all rounded-ui-xs bg-ui-control px-1.5 py-1 font-ui-mono text-[11px] select-all">
          {`"${command.command}" ${command.args.join(' ')}`}
        </code>
      </div>
    </details>
  );
}

function AgentActivity({ activity }: { activity: McpSessionState['activity'] }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-1 border-t border-ui-subtle pt-2">
      <span className="text-[11px] font-medium text-ui-secondary">
        {t('Agent activity')}
        {activity.length > 0 ? ` (${activity.length})` : ''}
      </span>
      <ol data-testid="agent-access-activity" className="max-h-36 overflow-y-auto flex flex-col gap-1">
        {activity.length === 0 && <li className="text-[11px] text-ui-muted">{t('No calls yet.')}</li>}
        {activity.map((a) => (
          <li key={a.id} className="flex flex-col gap-0.5" title={a.message}>
            <div className="flex items-baseline gap-1.5 min-w-0">
              <span className="shrink-0 font-ui-mono text-[11px] text-ui-muted tabular-nums">
                {new Date(a.at).toLocaleTimeString()}
              </span>
              <span className="flex-1 min-w-0 truncate font-ui-mono text-[11px]">{a.tool}</span>
              <span className={`shrink-0 text-[11px] ${a.ok ? 'text-ui-muted' : 'text-ui-warning font-medium'}`}>
                {a.ok ? t('Done') : t('Refused')}
              </span>
            </div>
            {!a.ok && a.message && (
              <p className="text-[11px] text-ui-warning break-words">{a.message}</p>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function AgentAccessPanel({
  state, activeDocName, onStart, onStartNew, onStop, onKeepConnected, onAllowFileAccess, onShareReferences, onAllowPictures, onFollow, onFollowAgain, onLive, panelRef, onClose,
}: AgentAccessPanelProps) {
  const { t } = useI18n();
  const isOn = state.status === 'on';
  const isStarting = state.status === 'starting';
  const isGranted = isOn && !state.link;
  const docName = state.docName ?? activeDocName ?? '';
  const followPaused = state.follow === true && state.followPaused === true;
  const primaryButtonClass =
    'min-h-7 py-1 px-2.5 rounded-ui-sm bg-ui-accent text-ui-accent-contrast font-medium cursor-pointer disabled:opacity-50 disabled:cursor-wait';
  const secondaryButtonClass =
    'min-h-7 py-1 px-2.5 rounded-ui-sm border border-ui-default hover:bg-ui-control-hover font-medium cursor-pointer disabled:opacity-50 disabled:cursor-wait';

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      role="dialog"
      aria-label={t('Agent access')}
      data-testid="agent-access-panel"
      className="w-[340px] max-w-[90vw] max-h-[calc(100vh-56px)] overflow-y-auto rounded-ui-md border border-ui-subtle bg-ui-panel text-ui-primary shadow-lg p-3 flex flex-col gap-2.5 text-[11.5px] leading-snug"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[12px]">{t('Agent access')}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('Close')}
          className="w-6 h-6 flex items-center justify-center rounded-ui-xs text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
        >
          ×
        </button>
      </div>

      {state.error && (
        <p role="alert" className="text-ui-warning break-words">
          {t('Could not start agent access: {error}', { error: state.error })}
        </p>
      )}

      {isStarting && state.link && (
        <p role="status" className="text-ui-muted">
          {t('Starting...')}
        </p>
      )}

      {isOn && state.link && (
        <p data-testid="agent-access-status" className="break-words">
          <span className="inline-block size-2 rounded-full bg-ui-accent mr-1.5 align-middle" aria-hidden />
          {state.docId
            ? t('Agents can work in "{name}".', { name: docName })
            : t('Ready. An agent can open a new canvas.')}
        </p>
      )}

      {isGranted && state.url && state.token && (
        <p data-testid="agent-access-status" className="break-words">
          <span className="inline-block size-2 rounded-full bg-ui-accent mr-1.5 align-middle" aria-hidden />
          {state.pendingCanvas ? t('Waiting for the agent to create a canvas.') : t('Agent access is on for "{name}".', { name: docName })}
        </p>
      )}

      {isOn && (
        <div className="flex flex-col gap-1">
          <ToggleSwitch
            checked={state.live !== false}
            disabled={!onLive}
            onChange={(on) => onLive?.(on)}
            label={t('Show strokes as they are drawn')}
            data-testid="agent-live-strokes"
          />
          <p className="text-ui-muted">
            {t('The ink appears under the agent\'s pointer. Your pen, a canvas move or Esc stops it, and nothing is drawn.')}
          </p>
        </div>
      )}

      {isOn && (
        <div className="flex flex-col gap-1">
          <ToggleSwitch
            checked={state.follow === true}
            disabled={!onFollow}
            onChange={(on) => onFollow?.(on)}
            label={t('Follow agent')}
            data-testid="agent-follow"
          />
          <p className="text-ui-muted">
            {t('The screen moves in to the part an agent draws, then back out. It stops when you move the canvas or draw.')}
          </p>
          <div className={followPaused ? 'flex items-center justify-between gap-2' : 'sr-only'}>
            <p role="status" className="text-ui-warning">
              {followPaused ? t('Paused because you moved the canvas or drew.') : null}
            </p>
            {followPaused && (
              <button
                type="button"
                data-testid="agent-follow-again"
                onClick={onFollowAgain}
                className="shrink-0 min-h-7 py-1 px-2.5 rounded-ui-sm border border-ui-accent-border text-ui-accent hover:bg-ui-control-hover font-medium cursor-pointer"
              >
                {t('Follow again')}
              </button>
            )}
          </div>
        </div>
      )}

      {!isOn && !state.link && state.lastEnded === 'tab-changed' && (
        <p role="status" className="text-ui-muted">{t('Agent access ended because you switched tabs.')}</p>
      )}
      {!isOn && !state.link && state.lastEnded === 'document-closed' && (
        <p role="status" className="text-ui-muted">{t('Agent access ended because the document was closed.')}</p>
      )}

      {!isGranted && (
        <div className="flex flex-col gap-1.5">
          <ToggleSwitch
            checked={state.link}
            disabled={isStarting || !onKeepConnected}
            onChange={(enabled) => onKeepConnected?.(enabled)}
            label={t('Keep agents connected')}
            data-testid="agent-keep-connected"
          />
          <p className="text-ui-muted">
            {t('Set up your AI app once. It reconnects by itself every time you open Aniframe.')}
          </p>
          {state.link && state.fileAccess === false ? (
            <>
              <p className="text-ui-warning">
                {t('Agents can see and draw, but cannot reach files. Allow it to let them open recent projects, look at pictures on this computer and save copies to Documents/Aniframe.')}
              </p>
              <button type="button" data-testid="agent-allow-files" onClick={onAllowFileAccess}
                className="min-h-7 py-1 px-2.5 rounded-ui-sm border border-ui-accent-border text-ui-accent hover:bg-ui-control-hover font-medium cursor-pointer">
                {t('Allow file access')}
              </button>
            </>
          ) : (
            <p className="text-ui-muted">
              {t('Agents can see and draw in the tab you have open, open new canvases and recent projects, look at pictures on this computer and save copies to Documents/Aniframe, until you turn this off.')}
            </p>
          )}
        </div>
      )}

      {isOn && state.link && (
        <>
          <p className="text-ui-muted">{t('The app can send previews of your drawing to its AI provider. Only connect apps you trust.')}</p>
          <AiApps />
          {state.linkCommand && <LinkSetup command={state.linkCommand} />}
        </>
      )}

      {!isOn && !state.link && (
        <div className="flex flex-col gap-2 border-t border-ui-subtle pt-2">
          <span className="font-medium">{t('Or allow access once')}</span>
          <p className="text-ui-muted">{t('The app can send previews of your drawing to its AI provider. Only connect apps you trust.')}</p>
          <p className="text-ui-muted">{t('Access ends when you stop it, switch tabs or close the canvas.')}</p>
          {activeDocName && (
            <div className="flex flex-col gap-1.5">
              <p className="break-words">{t('Let an AI app on this computer see and draw on "{name}".', { name: activeDocName })}</p>
              <button
                type="button"
                data-testid="agent-access-start"
                disabled={isStarting}
                onClick={onStart}
                className={primaryButtonClass}
              >
                {isStarting && !state.pendingCanvas ? t('Starting...') : t('Allow access to this document')}
              </button>
            </div>
          )}
          <div className={`flex flex-col gap-1.5 ${activeDocName ? 'border-t border-ui-subtle pt-2' : ''}`}>
            <p>{t('Let an AI app create a blank drawing or animation from your prompt. Other tabs stay private.')}</p>
            <button
              type="button"
              data-testid="agent-access-new"
              disabled={isStarting || !onStartNew}
              onClick={onStartNew}
              className={activeDocName ? secondaryButtonClass : primaryButtonClass}
            >
              {isStarting && state.pendingCanvas ? t('Starting...') : t('Allow one new canvas')}
            </button>
          </div>
        </div>
      )}

      {isGranted && state.url && state.token && (
        <div className="flex flex-col gap-2">
          <HttpSetup url={state.url} token={state.token} />
          <CopyField label={t('Server address')} value={state.url} />
          <CopyField label={t('Access token (send as a Bearer header)')} value={state.token} secret />
          <p className="text-[11px] text-ui-muted">
            {t('Keep the token private. A new one is made every time you allow access.')}
          </p>
          <button
            type="button"
            data-testid="agent-access-stop"
            onClick={onStop}
            className={secondaryButtonClass}
          >
            {t('Stop agent access')}
          </button>
        </div>
      )}

      <div className="flex flex-col gap-2 border-t border-ui-subtle pt-2">
        <span className="text-[11px] font-medium text-ui-secondary">{t('Permissions')}</span>
        <div className="flex flex-col gap-1">
          <ToggleSwitch
            checked={state.references === true}
            disabled={!onShareReferences}
            onChange={(allowed) => onShareReferences?.(allowed)}
            label={t('Share References with agents')}
            data-testid="agent-share-references"
          />
          <p className="text-ui-muted">
            {t('Agents can then see the pictures in your References panel, and those pictures are sent to the AI app provider.')}
          </p>
        </div>
        <div className="flex flex-col gap-1">
          <ToggleSwitch
            checked={state.pictures === true}
            disabled={!onAllowPictures}
            onChange={(allowed) => onAllowPictures?.(allowed)}
            label={t('Let agents copy pictures into the drawing')}
            data-testid="agent-allow-pictures"
          />
          <p className="text-ui-muted">
            {t('Off: agents look at a picture and draw it themselves. On: they may also place or copy it.')}
          </p>
        </div>
      </div>

      {isOn && <AgentActivity activity={state.activity} />}
    </div>
  );
}

/** Header button and panel. Shown only in the desktop app, where the local server exists. */
export function AgentAccessControl() {
  const { t } = useI18n();
  const state = useMcpSessionStore();
  const activeDocName = useDocumentStore((s) => s.documents.find((d) => d.id === s.activeDocumentId)?.name ?? null);
  const activeDocId = useDocumentStore((s) => s.activeDocumentId);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const closeAndReturnFocus = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && e.target instanceof Node && !rootRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeAndReturnFocus();
      }
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, closeAndReturnFocus]);

  const onStart = useCallback(() => {
    if (activeDocId && activeDocName) void mcpSession.start(activeDocId, activeDocName);
  }, [activeDocId, activeDocName]);

  const onStop = useCallback(() => {
    void mcpSession.stopAndCheckpoint((docId) => recoveryService.checkpointIfSafe(docId));
  }, []);

  const onKeepConnected = useCallback((enabled: boolean) => {
    if (enabled) {
      void mcpSession.setLinkEnabled(true);
      return;
    }
    // Remember the choice first, then stop the way a grant does: revoke at once, keep the edits.
    void mcpSession.stopAndCheckpoint((docId) => recoveryService.checkpointIfSafe(docId));
    void mcpSession.setLinkEnabled(false);
  }, []);

  if (!isTauriEnvironment()) return null;
  const isOn = state.status === 'on';

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        data-testid="agent-access-button"
        onClick={() => setOpen((v) => !v)}
        aria-pressed={isOn}
        aria-expanded={open}
        aria-label={t('Agent access')}
        title={isOn ? t('Agent access is on') : t('Agent access')}
        className={`min-w-6 h-6 px-1.5 rounded-ui-sm flex items-center justify-center gap-1 text-[11px] transition-colors cursor-pointer ${
          isOn
            ? 'bg-ui-control-active text-ui-accent border border-ui-accent-border'
            : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
        }`}
      >
        <Bot className="w-3.5 h-3.5" aria-hidden="true" />
        {isOn && <span className="size-1.5 rounded-full bg-ui-accent" aria-hidden />}
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1 z-50">
          <AgentAccessPanel
            state={state}
            activeDocName={activeDocName}
            onStart={onStart}
            onStartNew={() => void mcpSession.startNew()}
            onStop={onStop}
            onKeepConnected={onKeepConnected}
            onAllowFileAccess={() => void mcpSession.allowFileAccess()}
            onShareReferences={(allowed) => mcpSession.setReferencesAllowed(allowed)}
            onAllowPictures={(allowed) => mcpSession.setPicturesAllowed(allowed)}
            onFollow={(on) => mcpSession.setFollow(on)}
            onFollowAgain={() => mcpSession.resumeFollow()}
            onLive={(on) => mcpSession.setLive(on)}
            panelRef={panelRef}
            onClose={closeAndReturnFocus}
          />
        </div>
      )}
    </div>
  );
}
