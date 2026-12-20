/** DI token, kept in its own file so modules and providers can import it without a cycle. */
export const S3_CLIENT = Symbol('S3_CLIENT');
