import {readFile} from 'node:fs/promises';
import type {Pool} from 'pg';
import {ModelSelection} from '../shared/llm/client';
import {responsesClient, vertexClient} from '../shared/llm/providers';
import {selectedModel, slipsRegion, vertexServing} from './config';
import {slipPool} from './database';
import {PhotoConflict, SlipStorage, taskQueue} from './infrastructure';
import {slipModel} from './providers';
import {apiKeyRequest, vertexRequest} from '../shared/llm/transport';
import {googleTransport, RemoteFailure} from '../shared/transport';

function localPhotos(pool: Pool): SlipStorage {
  return {
    async save(key, photo, hash) {
      // A single conflict-aware statement returns the winning upload across emulator workers.
      const {rows: [row]} = await pool.query<{generation: string; checksum: string}>(`
        INSERT INTO local_slip_photo(object_key, photo, checksum) VALUES ($1, $2, $3)
        ON CONFLICT (object_key) DO UPDATE SET object_key = excluded.object_key
        RETURNING generation, checksum`, [key, photo, hash]);
      if (row.checksum !== hash) throw new PhotoConflict();
      return row.generation;
    },
    async read(key, generation, signal) {
      signal?.throwIfAborted();
      const {rows: [row]} = await pool.query<{photo: Buffer}>(`
        SELECT photo FROM local_slip_photo WHERE object_key=$1 AND generation=$2`, [key, generation]);
      signal?.throwIfAborted();
      if (!row) throw new RemoteFailure(404);
      return row.photo;
    },
    async remove(key, generation) {
      await pool.query('DELETE FROM local_slip_photo WHERE object_key=$1 AND generation=$2', [key, generation]);
    },
  };
}

export async function localSlipDependencies(project: string) {
  const mode = process.env.SLIPS_LOCAL_MODE;
  if (!mode) return undefined;
  const tasks = process.env.CLOUD_TASKS_EMULATOR_HOST ?? '';
  if (project !== 'demo-mtl' || process.env.FUNCTIONS_EMULATOR !== 'true' ||
      !/^127\.0\.0\.1:\d+$/.test(tasks) ||
      !/^127\.0\.0\.1:\d+$/.test(process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '') ||
      (mode !== 'live' && mode !== 'fixture')) {
    throw new Error('Slip local mode requires loopback demo-mtl emulators');
  }
  return {
    storage: localPhotos(await slipPool()),
    enqueue: taskQueue(project, slipsRegion.value(), '', fetch, new URL(`http://${tasks}`)),
    selection: selectedModel,
    async provider(selection: ModelSelection) {
      if (mode === 'fixture') {
        const path = process.env.SLIPS_LOCAL_FIXTURE;
        if (!path) throw new Error('Slip model fixture unavailable');
        const fixture = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
        return slipModel({generateJson: async ({schema}) => fixture[schema.name]});
      }
      if (selection.provider === 'vertex') {
        const vertexProject = process.env.SLIPS_LOCAL_VERTEX_PROJECT ?? '';
        if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(vertexProject) || vertexProject.startsWith('demo-')) {
          throw new Error('Slip local Vertex project unavailable');
        }
        return slipModel(vertexClient(vertexProject, selection.model, vertexRequest(googleTransport()), vertexServing()));
      }
      const key = (selection.provider === 'deepseek' ? process.env.DEEPSEEK_API_KEY : process.env.OPENAI_API_KEY)?.trim();
      if (!key) throw new Error('Slip local API key unavailable');
      return slipModel(responsesClient(selection.provider, selection.model, apiKeyRequest(key)));
    },
  };
}
