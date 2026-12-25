import { PasswordService } from './password.service';

describe('PasswordService', () => {
  const service = new PasswordService();

  beforeAll(async () => {
    await service.onModuleInit();
  });

  it('hashes with Argon2id and the OWASP parameters', async () => {
    const hash = await service.hash('correct horse battery staple');
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  });

  it('verifies the right password and rejects a wrong one', async () => {
    const hash = await service.hash('correct horse battery staple');
    await expect(service.verifyOrDummy(hash, 'correct horse battery staple')).resolves.toBe(true);
    await expect(service.verifyOrDummy(hash, 'wrong password')).resolves.toBe(false);
  });

  it('returns false (after doing the work) for an unknown user', async () => {
    await expect(service.verifyOrDummy(null, 'anything')).resolves.toBe(false);
  });

  it('returns false for a malformed stored hash instead of throwing', async () => {
    await expect(service.verifyOrDummy('not-a-hash', 'anything')).resolves.toBe(false);
  });
});
