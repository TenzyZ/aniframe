/**
 * Asks the artist whether an agent may put a picture or video beside the canvas. A card, not a
 * dialog: drawing goes on, and it takes no focus.
 */
import { useEffect } from 'react';
import { useI18n } from '../i18n';
import { answerConsent, dropRevoked, useAgentConsentStore } from '../services/mcp/agentConsent';
import { useMcpSessionStore } from '../services/mcp/mcpSession';

/** A click answers without moving focus away from what the artist was doing. */
const keepFocus = (e: { preventDefault(): void }) => e.preventDefault();

/** Open questions go when access is turned off or a one-time grant's tab ends. */
export const dropWhenAccessEnds = () => useMcpSessionStore.subscribe(dropRevoked);

export function AgentConsentCard() {
  const { t } = useI18n();
  const question = useAgentConsentStore((s) => s.queue[0]);
  const more = useAgentConsentStore((s) => Math.max(0, s.queue.length - 1));
  useEffect(dropWhenAccessEnds, []);
  if (!question) return null;

  const video = question.kind === 'video';
  const button = 'min-h-7 px-2.5 py-1 rounded-ui-sm border cursor-pointer';
  return (
    <div
      key={question.key}
      data-testid="agent-consent-card"
      role="region"
      aria-label={t('Question from your AI agent')}
      // Above the export notice, which sits at the bottom too.
      className="fixed bottom-16 left-1/2 -translate-x-1/2 z-50 w-80 max-w-[90vw] bg-ui-floating border border-ui-default text-ui-primary p-3 rounded-ui-lg shadow-ui-floating flex flex-col gap-2 text-xs"
    >
      <p role="status" className="font-medium">
        {video
          ? t('Your AI agent wants to open a video in Video Reference')
          : t('Your AI agent wants to add a picture to References')}
      </p>
      {question.thumbnail && (
        <img src={question.thumbnail} alt={question.name} className="max-h-32 w-full object-contain bg-ui-void rounded-ui-sm" />
      )}
      <p className="break-all">{question.name}</p>
      {question.folder && <p className="break-all text-ui-muted">{question.folder}</p>}
      <div className="flex flex-wrap justify-end items-center gap-2">
        {more > 0 && <span className="mr-auto text-ui-muted">{t('{count} more waiting', { count: more })}</span>}
        <button
          type="button"
          data-testid="agent-consent-refuse"
          onMouseDown={keepFocus}
          onClick={() => answerConsent(question.key, false)}
          className={`${button} border-ui-default hover:bg-ui-control-hover`}
        >
          {t("Don't allow")}
        </button>
        <button
          type="button"
          data-testid="agent-consent-allow"
          onMouseDown={keepFocus}
          onClick={() => answerConsent(question.key, true)}
          className={`${button} border-ui-accent-border text-ui-accent hover:bg-ui-control-hover`}
        >
          {video ? t('Allow and let agents look at it') : t('Allow')}
        </button>
      </div>
    </div>
  );
}
