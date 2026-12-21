import { FREE_ATTEMPTS, lockSecondsFor } from './login-throttle';

describe('lockSecondsFor', () => {
  it('allows the first attempts freely', () => {
    for (let failures = 0; failures < FREE_ATTEMPTS; failures++) {
      expect(lockSecondsFor(failures)).toBe(0);
    }
  });

  it('backs off exponentially from the 5th failure', () => {
    expect(lockSecondsFor(5)).toBe(30);
    expect(lockSecondsFor(6)).toBe(60);
    expect(lockSecondsFor(7)).toBe(120);
  });

  it('caps the lock at one hour', () => {
    expect(lockSecondsFor(12)).toBe(3600);
    expect(lockSecondsFor(1000)).toBe(3600);
  });
});
