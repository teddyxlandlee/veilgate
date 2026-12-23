/**
 * The example's deliberately small login adapter.
 *
 * This is a local demo, not a production login: the password lives in server
 * configuration and is sent to the server over plain HTTP. A real deployment
 * should use a login method with an appropriate credential-custody model.
 */

import {
  LoginError,
  constantTimeStringEqual,
  type LoginInput,
  type LoginMethod,
  type LoginPrincipal
} from '@veilgate/auth';

export const DEMO_LOGIN_METHOD = 'demo-password';
export const DEFAULT_DEMO_PASSWORD = 'veilgate-demo';

export function createDemoPasswordLogin(password: string): LoginMethod {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('the example password must be a non-empty string');
  }
  return {
    credentialCustody: 'server-session',
    async verifyLogin(input: LoginInput): Promise<LoginPrincipal> {
      if (
        typeof input.body !== 'object' ||
        input.body === null ||
        Array.isArray(input.body)
      ) {
        throw new LoginError(400, 'bad-request', '请求体必须是 JSON 对象');
      }
      const candidate = (input.body as { password?: unknown }).password;
      if (
        typeof candidate !== 'string' ||
        candidate.length === 0 ||
        candidate.length > 1024 ||
        !constantTimeStringEqual(candidate, password)
      ) {
        throw new LoginError(401, 'bad-password', '密码错误');
      }
      return {
        sub: 'demo-user',
        jti: crypto.randomUUID(),
        method: DEMO_LOGIN_METHOD
      };
    }
  };
}
