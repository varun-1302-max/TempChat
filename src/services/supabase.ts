import type { SupabaseClient } from '@supabase/supabase-js';

const STORAGE_KEY_URL = 'tempchat_supabase_url';
const STORAGE_KEY_KEY = 'tempchat_supabase_anon_key';

export interface SupabaseConfig {
  url: string;
  anonKey: string;
  isConfigured: boolean;
  source: 'env' | 'custom' | 'none';
}

function safeGetStorage(key: string): string {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

export function getSupabaseConfig(): SupabaseConfig {
  const env = (typeof import.meta !== 'undefined' && import.meta.env)
    ? import.meta.env
    : ({} as Record<string, string>);
  const envUrl = env.VITE_SUPABASE_URL || '';
  const envKey = env.VITE_SUPABASE_ANON_KEY || '';

  const customUrl = safeGetStorage(STORAGE_KEY_URL);
  const customKey = safeGetStorage(STORAGE_KEY_KEY);

  if (customUrl && customKey) {
    return {
      url: customUrl.trim(),
      anonKey: customKey.trim(),
      isConfigured: true,
      source: 'custom',
    };
  }

  if (envUrl && envKey && !envUrl.includes('your-project-id')) {
    return {
      url: envUrl.trim(),
      anonKey: envKey.trim(),
      isConfigured: true,
      source: 'env',
    };
  }

  return {
    url: '',
    anonKey: '',
    isConfigured: false,
    source: 'none',
  };
}

let cachedClient: SupabaseClient | null = null;
let cachedConfigKey = '';
let pendingInit: Promise<SupabaseClient | null> | null = null;

/**
 * Synchronous accessor preserving existing service contract.
 * Returns null until initialized via ensureSupabaseClient() when configured.
 */
export function getSupabaseClient(): SupabaseClient | null {
  const config = getSupabaseConfig();
  if (!config.isConfigured) {
    return null;
  }
  const configKey = `${config.url}_${config.anonKey}`;
  if (cachedClient && cachedConfigKey === configKey) {
    return cachedClient;
  }
  return null;
}

/**
 * Lazily loads @supabase/supabase-js only when Supabase credentials are configured.
 */
export async function ensureSupabaseClient(): Promise<SupabaseClient | null> {
  const config = getSupabaseConfig();
  if (!config.isConfigured) {
    return null;
  }

  const configKey = `${config.url}_${config.anonKey}`;
  if (cachedClient && cachedConfigKey === configKey) {
    return cachedClient;
  }
  if (pendingInit) {
    return pendingInit;
  }

  pendingInit = (async () => {
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const client = createClient(config.url, config.anonKey, {
        realtime: {
          params: {
            eventsPerSecond: 10,
          },
        },
      });
      cachedClient = client;
      cachedConfigKey = configKey;
      return client;
    } catch (err) {
      console.error('Failed to initialize Supabase client:', err);
      return null;
    } finally {
      pendingInit = null;
    }
  })();

  return pendingInit;
}

export async function testSupabaseConnection(
  url: string,
  anonKey: string
): Promise<{ success: boolean; message: string }> {
  try {
    const { createClient } = await import('@supabase/supabase-js');
    const client = createClient(url.trim(), anonKey.trim());
    const { error } = await client.from('rooms').select('id').limit(1);
    if (error) {
      if (error.code === '42P01') {
        return {
          success: true,
          message: 'Connected to Supabase, but tables not found yet. Please run the SQL schema in your SQL Editor.',
        };
      }
      return {
        success: false,
        message: error.message || 'Error querying database',
      };
    }

    return {
      success: true,
      message: 'Successfully connected to Supabase and verified tables!',
    };
  } catch (err: unknown) {
    return {
      success: false,
      message: err instanceof Error ? err.message : 'Network error connecting to Supabase',
    };
  }
}

export function saveSupabaseConfig(url: string, anonKey: string): void {
  try {
    localStorage.setItem(STORAGE_KEY_URL, url.trim());
    localStorage.setItem(STORAGE_KEY_KEY, anonKey.trim());
  } catch {
    // Ignore storage write error
  }
  cachedClient = null;
  cachedConfigKey = '';
  pendingInit = null;
}

export function clearSupabaseConfig(): void {
  try {
    localStorage.removeItem(STORAGE_KEY_URL);
    localStorage.removeItem(STORAGE_KEY_KEY);
  } catch {
    // Ignore storage remove error
  }
  cachedClient = null;
  cachedConfigKey = '';
  pendingInit = null;
}
