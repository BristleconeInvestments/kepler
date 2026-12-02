import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { MastraAuthWorkos } from '@mastra/auth-workos';

const require = createRequire(import.meta.resolve('@mastra/auth-workos'));
const { sessionEncryption } = await import(pathToFileURL(require.resolve('@workos/authkit-session')).href);
const cookiePassword = 'kepler-regression-test-password-at-least-32-characters';

for (const withOrganization of [false, true]) {
  test(`callback seals a readable session ${withOrganization ? 'with' : 'without'} optional fields`, async () => {
    const provider = new MastraAuthWorkos({
      apiKey: 'sk_test_placeholder',
      clientId: 'client_test',
      session: { cookiePassword },
    });
    const response = {
      user: { id: 'user_test', email: 'test@example.com', emailVerified: true, firstName: undefined, createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-02-01T00:00:00Z'), lastSignInAt: new Date('2026-03-01T00:00:00Z') },
      accessToken: 'test-access-token',
      refreshToken: 'test-refresh-token',
      organizationId: withOrganization ? 'org_test' : undefined,
      impersonator: withOrganization ? { email: 'admin@example.com', reason: 'test' } : undefined,
    };
    provider.workos.userManagement.authenticateWithCode = async (input) => {
      assert.deepEqual(input, { clientId: 'client_test', code: 'test-code' });
      return response;
    };
    const result = await provider.handleCallback('test-code', 'test-state');
    assert.equal(result.user.id, response.user.id);
    assert.deepEqual(result.tokens, { accessToken: response.accessToken, refreshToken: response.refreshToken });
    assert.equal(result.cookies.length, 1);
    const cookie = result.cookies[0];
    assert.match(cookie, /^wos_session=/);
    assert.match(cookie, /; HttpOnly/);
    const sealed = cookie.split(';')[0].slice('wos_session='.length);
    const session = await sessionEncryption.unsealData(sealed, { password: cookiePassword });
    assert.deepEqual(session, JSON.parse(JSON.stringify(response)));
  });
}