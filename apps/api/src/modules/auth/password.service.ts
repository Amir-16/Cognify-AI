import { Injectable, type OnModuleInit } from '@nestjs/common';
import { hash, verify, type Options } from '@node-rs/argon2';

/**
 * Argon2id with OWASP's recommended minimum (19 MiB memory, 2 iterations,
 * 1 lane). Memory-hard, so GPU guessing is expensive. Argon2id is the
 * library's default algorithm (its `Algorithm` const enum can't be read under
 * isolatedModules); password.service.spec.ts asserts the `$argon2id$` prefix.
 */
const ARGON2_OPTIONS: Options = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
};

@Injectable()
export class PasswordService implements OnModuleInit {
  /** Hash of a random string, verified when the user doesn't exist (see verifyOrDummy). */
  private dummyHash = '';

  async onModuleInit(): Promise<void> {
    this.dummyHash = await hash(`dummy-${String(Math.random())}`, ARGON2_OPTIONS);
  }

  hash(password: string): Promise<string> {
    return hash(password, ARGON2_OPTIONS);
  }

  /**
   * Verifies a password. When there is no stored hash (unknown email), it still
   * runs a full Argon2 verification against a dummy hash, so the response time
   * doesn't reveal whether an account exists.
   */
  async verifyOrDummy(storedHash: string | null, password: string): Promise<boolean> {
    if (storedHash === null) {
      await verify(this.dummyHash, password).catch(() => false);
      return false;
    }
    return verify(storedHash, password).catch(() => false);
  }
}
