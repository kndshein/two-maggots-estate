import { describe, expect, it } from 'vitest';
import { buildAgentEnv, GITHUB_TOKEN_KEYS, STRIPPED_ENV_KEYS } from '../../src/core/env';

describe('buildAgentEnv (hard rule 1)', () => {
  const source = {
    PATH: '/usr/bin',
    HOME: '/home/papa',
    ANTHROPIC_API_KEY: 'sk-ant-xxx',
    ANTHROPIC_AUTH_TOKEN: 'tok',
    OPENAI_API_KEY: 'sk-openai',
    GEMINI_API_KEY: 'gem',
    GOOGLE_API_KEY: 'goog',
  };

  it('strips every API key variable', () => {
    const env = buildAgentEnv(source);
    for (const key of STRIPPED_ENV_KEYS) expect(env).not.toHaveProperty(key);
  });

  it('covers exactly the keys the spec names', () => {
    expect([...STRIPPED_ENV_KEYS].sort()).toEqual(
      [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'GEMINI_API_KEY',
        'GOOGLE_API_KEY',
        'OPENAI_API_KEY',
      ].sort(),
    );
  });

  it('keeps everything else, including PATH', () => {
    const env = buildAgentEnv(source);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/papa');
  });

  it('strips keys whatever their case (Windows env names are case-insensitive)', () => {
    const env = buildAgentEnv({ Anthropic_Api_Key: 'x', openai_api_key: 'y', Path: 'C:\\Windows' });
    expect(Object.keys(env)).toEqual(['Path']);
  });

  it('strips keys passed as extras too', () => {
    const env = buildAgentEnv({ PATH: '/bin' }, { ANTHROPIC_API_KEY: 'sneaky', ESTATE: '1' });
    expect(env).toEqual({ PATH: '/bin', ESTATE: '1' });
  });

  it('strips other keys when asked, like GitHub sign-ins for agents that only read', () => {
    const source = { PATH: '/bin', gh_token: 'gho_x', GITHUB_TOKEN: 'ghp_y', GH_HOST: 'github.com' };
    expect(buildAgentEnv(source, {}, GITHUB_TOKEN_KEYS)).toEqual({ PATH: '/bin', GH_HOST: 'github.com' });
    expect(buildAgentEnv(source)).toEqual(source);
  });

  it('defaults to process.env without modifying it', () => {
    process.env.ANTHROPIC_API_KEY = 'from-process';
    try {
      const env = buildAgentEnv();
      expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(process.env.ANTHROPIC_API_KEY).toBe('from-process');
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });
});
