export type PluginId =
  | 'web-capture'
  | 'chrome-bridge'
  | 'video-distill'
  | 'transcriber'
  | 'vault-mcp'
  | 'pdf-ppt'
  | 'practice'
  | (string & {});

export type PluginState = 'registered' | 'active' | 'degraded' | 'disabled' | 'failed';

export interface PluginManifest {
  id: PluginId;
  name: string;
  version: string;
  description: string;
  /** Optional plugins may fail or stay disabled without affecting the kernel. */
  optional: boolean;
  capabilities: string[];
}

export interface PluginHealth {
  id: PluginId;
  name: string;
  version: string;
  description: string;
  state: PluginState;
  optional: boolean;
  error: string | null;
  capabilities: string[];
  updatedAt: string;
}
