import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CrashRecoveryModal } from '../CrashRecoveryModal';

const session = { session_id: 'closed-1-doc', timestamp: 1, pid: 0, has_thumbnail: false, manifest_json: '{"documentName":"Cat"}' };

const dialog = (variant?: 'closed') =>
  renderToStaticMarkup(
    <CrashRecoveryModal isOpen sessions={[session]} variant={variant}
      onRestore={async () => {}} onDiscard={async () => {}} onDiscardAll={async () => {}} onClose={() => {}} />
  );

describe('Recently Closed dialog', () => {
  it('lists closed canvases without crash wording', () => {
    const html = dialog('closed');
    expect(html).toContain('Recently Closed');
    expect(html).toContain('Unsaved canvases you close are kept for 7 days');
    expect(html).toContain('Closed At');
    expect(html).toContain('Cat');
    expect(html).not.toContain('unexpected shutdown');
    expect(html).not.toContain('Previous PID');
  });

  it('is still the crash dialog without a variant', () => {
    const html = dialog();
    expect(html).toContain('unexpected shutdown');
    expect(html).toContain('Previous PID');
  });
});
