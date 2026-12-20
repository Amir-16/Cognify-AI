/** DI token, kept in its own file so modules and providers can import it without a cycle. */
export const REDIS_CLIENT = Symbol('REDIS_CLIENT');
