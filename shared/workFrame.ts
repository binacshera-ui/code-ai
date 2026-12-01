export interface WorkFrameArtifact {
  id: string;
  title: string;
  summary: string;
  reference: string | null;
  updatedAt: string;
  revision: number;
  source: 'user' | 'agent';
}

export interface WorkFrame {
  enabled: boolean;
  artifacts: WorkFrameArtifact[];
}

export type WorkFrameMutation =
  | { action: 'configure'; enabled: boolean }
  | { action: 'upsert'; id?: string; title: string; summary?: string; reference?: string | null; expectedRevision?: number }
  | { action: 'remove'; id: string; expectedRevision: number };
