/** DI token, kept in its own file so modules and providers can import it without a cycle. */
export const S3_CLIENT = Symbol('S3_CLIENT');
/** A second client configured with the browser-facing endpoint, used only to sign URLs. */
export const S3_PRESIGN_CLIENT = Symbol('S3_PRESIGN_CLIENT');
