import {
  getChangelogForVersion,
  hasStructuredChangelogMarkdown,
  parseChangelogSections,
} from '../utils/changelog';
import { ChangelogBox } from './ChangelogBox';
import { useI18n } from '../i18n';
import { useUpdaterStore } from '../stores/useUpdaterStore';

/** Settings and About show the pending release first, otherwise the installed one. */
export function VersionNotes({ currentVersion }: { currentVersion: string }) {
  const version = useUpdaterStore((s) => s.status === 'available' ? s.availableVersion : null);
  const notes = useUpdaterStore((s) => s.releaseNotes);
  if (version && notes?.trim()) return <UpdateNotes version={version} notes={notes} />;
  const installed = getChangelogForVersion(currentVersion) ?? getChangelogForVersion();
  return installed ? <UpdateNotes version={installed.version} notes={installed.rawBody} /> : null;
}

export function UpdateNotes({ version, notes }: { version: string; notes: string | null }) {
  const { t } = useI18n();
  const rawBody = notes?.trim() || '';
  const sections = hasStructuredChangelogMarkdown(rawBody) ? parseChangelogSections(rawBody) : [];

  return (
    <div className="w-full min-w-0 space-y-1.5">
      <h3 className="text-xs font-medium text-ui-primary">{t("What's New in v{version}", { version })}</h3>
      {sections.length ? (
        <ChangelogBox entry={{ version, sections, rawBody }} maxHeightClass="max-h-48" />
      ) : (
        <div className="bg-ui-header rounded-ui-md p-3 max-h-44 overflow-y-auto border border-ui-subtle select-text">
          <pre className="whitespace-pre-wrap break-words font-ui-sans text-[11px] leading-relaxed text-ui-secondary">
            {rawBody || t('Bug fixes and performance improvements.')}
          </pre>
        </div>
      )}
    </div>
  );
}
