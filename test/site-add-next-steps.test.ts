import { describe, expect, it } from 'vitest';
import { nextSteps } from '../src/cli/admin-commands.js';

describe('dossier site add: next steps', () => {
  it('gives browser sites the tracker tag and the server key command', () => {
    const lines = nextSteps({ id: 'docs', hosts: ['docs.example.com'], settings: {} });
    expect(lines.join('\n')).toContain('<script defer src="https://<dossier>/api/collect"></script> on docs.example.com');
    expect(lines.join('\n')).toContain('dossier site key docs');
  });

  it('gives relay sites the relay setup and never a script tag', () => {
    const text = nextSteps({ id: 'marketing', hosts: ['www.example.com'], settings: { ingest: 'relay' } }).join('\n');
    expect(text).not.toContain('<script');
    expect(text).toContain('dossier site key marketing');
    expect(text).toContain('createRelay() from @trevor050/dossier/relay');
    expect(text).toContain('initDossier({ transport })');
    expect(text).toContain('docs/relay.md');
  });
});
