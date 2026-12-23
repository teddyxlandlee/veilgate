import { describe, expect, it } from 'vitest';
import {
  DeploymentConfigError,
  resolveDeploymentConfig,
  validateDeploymentConfig
} from '@veilgate/core';
import { makeConfig } from './helpers.js';

describe('deployment config', () => {
  it('defaults to the recommended auth-origin + main-callback topology', () => {
    const config = resolveDeploymentConfig({
      PUBLIC_HOST: 'main.example',
      AUTH_HOST: 'auth.main.example'
    });
    expect(config.topology).toEqual({
      mode: 'auth-origin',
      mainHost: 'main.example',
      authHost: 'auth.main.example',
      sessionHandoff: 'main-callback'
    });
    expect(config.sessionCookieName).toBe('__Host-veilgate_session');
    expect(config.requireHttps).toBe(true);
    expect(config.resourcesMayExecuteScripts).toBe(true);
  });

  it('allows same-origin with an omitted auth host', () => {
    const config = resolveDeploymentConfig({
      AUTH_MODE: 'same-origin',
      PUBLIC_HOST: 'main.example'
    });
    expect(config.topology).toEqual({
      mode: 'same-origin',
      mainHost: 'main.example',
      authHost: 'main.example'
    });
    expect(config.sessionCookieName).toBe('__Host-veilgate_session');
  });

  it('rejects same-origin with origin-local reusable secrets while resources may run scripts', () => {
    expect(() =>
      validateDeploymentConfig(makeConfig('same-origin'), {
        credentialCustody: 'origin-local-reusable-secret'
      })
    ).toThrow(DeploymentConfigError);
    expect(() =>
      validateDeploymentConfig(makeConfig('same-origin', 'main-callback', {
        resourcesMayExecuteScripts: false
      }), { credentialCustody: 'origin-local-reusable-secret' })
    ).not.toThrow();
  });

  it('accepts same-origin with an external authenticator or server session', () => {
    for (const custody of ['external-authenticator', 'server-session'] as const) {
      expect(() =>
        validateDeploymentConfig(makeConfig('same-origin'), { credentialCustody: custody })
      ).not.toThrow();
    }
  });

  it('rejects missing or equal auth hosts in auth-origin mode', () => {
    expect(() =>
      resolveDeploymentConfig({ PUBLIC_HOST: 'main.example' })
    ).toThrow(DeploymentConfigError);
    expect(() =>
      resolveDeploymentConfig({
        PUBLIC_HOST: 'main.example',
        AUTH_HOST: 'main.example'
      })
    ).toThrow(DeploymentConfigError);
  });

  it('requires authHost to be a strict subdomain for domain-cookie', () => {
    expect(() =>
      resolveDeploymentConfig({
        PUBLIC_HOST: 'main.example',
        AUTH_HOST: 'auth.other.example',
        SESSION_HANDOFF: 'domain-cookie'
      })
    ).toThrow(DeploymentConfigError);
    expect(() =>
      resolveDeploymentConfig({
        PUBLIC_HOST: 'main.example',
        AUTH_HOST: 'main.example.evil.example',
        SESSION_HANDOFF: 'domain-cookie'
      })
    ).toThrow(DeploymentConfigError);
    const config = resolveDeploymentConfig({
      PUBLIC_HOST: 'main.example',
      AUTH_HOST: 'auth.main.example',
      SESSION_HANDOFF: 'domain-cookie'
    });
    expect(config).toMatchObject({
      topology: { sessionHandoff: 'domain-cookie' },
      sessionCookieName: '__Secure-veilgate_session'
    });
  });

  it('rejects cookie-prefix mismatches', () => {
    expect(() =>
      validateDeploymentConfig(
        makeConfig('auth-origin', 'main-callback', { sessionCookieName: '__Secure-veilgate_session' })
      )
    ).toThrow(DeploymentConfigError);
    expect(() =>
      validateDeploymentConfig(
        makeConfig('auth-origin', 'domain-cookie', { sessionCookieName: '__Host-veilgate_session' })
      )
    ).toThrow(DeploymentConfigError);
    expect(() =>
      validateDeploymentConfig(
        makeConfig('auth-origin', 'main-callback', { sessionCookieName: 'plain_session' })
      )
    ).toThrow(DeploymentConfigError);
  });

  it('validates optional origins and numeric configuration', () => {
    expect(() =>
      resolveDeploymentConfig({
        PUBLIC_HOST: 'main.example',
        AUTH_HOST: 'auth.main.example',
        PUBLIC_ORIGIN: 'https://evil.example'
      })
    ).toThrow(DeploymentConfigError);
    expect(() =>
      resolveDeploymentConfig({
        PUBLIC_HOST: 'main.example',
        AUTH_HOST: 'auth.main.example',
        SESSION_MAX_AGE: '0'
      })
    ).toThrow(DeploymentConfigError);
    expect(() =>
      resolveDeploymentConfig({
        PUBLIC_HOST: 'main.example',
        AUTH_HOST: 'auth.main.example',
        RESOURCES_MAY_EXECUTE_SCRIPTS: 'maybe'
      })
    ).toThrow(DeploymentConfigError);
  });

  it('supports an explicit dev HTTP configuration with non-prefixed cookies', () => {
    const config = resolveDeploymentConfig(
      { PUBLIC_HOST: 'localhost', AUTH_HOST: 'auth.localhost' },
      { requireHttps: false }
    );
    expect(config.requireHttps).toBe(false);
    expect(config.sessionCookieName).toBe('veilgate_session');
    expect(config.topology.mode).toBe('auth-origin');
  });

  it('normalises platform preview suffixes without hard-coding them in core', () => {
    const config = resolveDeploymentConfig(
      { PUBLIC_HOST: 'main.example', AUTH_HOST: 'auth.main.example' },
      { blockedHostSuffixes: ['.netlify.app'] }
    );
    expect(config.blockedHostSuffixes).toEqual(['.netlify.app']);
  });
});
