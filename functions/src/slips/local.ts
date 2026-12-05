import {readFile} from 'node:fs/promises';
import {logger} from 'firebase-functions';
import {HttpsError} from 'firebase-functions/v2/https';
import type {Pool} from 'pg';
import {InvalidModelResponse, ModelClient, ModelSelection} from '../shared/llm/client';
import {responsesClient, vertexClient} from '../shared/llm/providers';
import {slipsRegion, vertexServing} from './config';
import {slipPool, SlipTask} from './database';
import {PhotoConflict, SlipStorage, taskQueue} from './infrastructure';
import {slipModel} from './providers';
import {apiKeyRequest, vertexRequest} from '../shared/llm/transport';
import {googleTransport, readJson, RemoteFailure} from '../shared/transport';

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

function recordModelOutputs(client: ModelClient, pool: Pool, task: Pick<SlipTask, 'id' | 'attempts'>): ModelClient {
  return {
    async generateJson(request) {
      const started = performance.now();
      let output: string | undefined;
      let failure: string | null = null;
      try {
        const generated = await client.generateJson({...request, onOutputText: text => { output = text; }});
        output ??= JSON.stringify(generated);
        return generated;
      } catch (error) {
        failure = error instanceof InvalidModelResponse ? 'invalid_model_response'
          : error instanceof RemoteFailure ? `http_${error.status}`
            : request.signal.aborted ? 'timeout' : 'request_failed';
        throw error;
      } finally {
        try {
          await pool.query(`
            INSERT INTO local_slip_model_output(task_id, attempt, stage, elapsed_ms, instructions, input_text, output, failure)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [task.id, task.attempts, request.schema.name, Math.round(performance.now() - started), request.instructions,
            JSON.stringify(request.inputs.flatMap(input => input.type === 'text' ? [input.text] : [])),
            output === undefined ? null : Buffer.from(output), failure]);
        } catch {
          logger.warn('slip_local_model_output_unavailable');
        }
      }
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
  const portalToken = process.env.SLIPS_LOCAL_PORTAL_TOKEN;
  if (!portalToken) throw new Error('Slip local portal unavailable');
  async function portal(path: string, signal: AbortSignal) {
    return readJson(await fetch(`http://127.0.0.1:4173/internal/${path}`, {
      headers: {Authorization: `Bearer ${portalToken}`}, signal, redirect: 'error',
    }));
  }
  const pool = await slipPool();
  async function modelClient(selection: ModelSelection, signal: AbortSignal): Promise<ModelClient> {
    if (mode === 'fixture') {
      const path = process.env.SLIPS_LOCAL_FIXTURE;
      if (!path) throw new Error('Slip model fixture unavailable');
      const fixture = JSON.parse(await readFile(path, 'utf8')) as {
        replies: Record<string, unknown>; modelReplies: Record<string, Record<string, unknown>>;
      };
      const replies = Object.hasOwn(fixture.modelReplies, selection.model) ? fixture.modelReplies[selection.model] : fixture.replies;
      return {generateJson: async ({schema}) => replies[schema.name]};
    }
    if (selection.provider === 'vertex') {
      const vertexProject = process.env.SLIPS_LOCAL_VERTEX_PROJECT ?? '';
      if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(vertexProject) || vertexProject.startsWith('demo-')) {
        throw new Error('Slip local Vertex project unavailable');
      }
      return vertexClient(vertexProject, selection.model, vertexRequest(googleTransport()), vertexServing());
    }
    const {key} = await portal(`key/${selection.provider}`, signal) as {key?: string};
    if (!key) throw new Error('Slip local API key unavailable');
    return responsesClient(selection.provider, selection.model, apiKeyRequest(key));
  }
  return {
    storage: localPhotos(pool),
    enqueue: taskQueue(project, slipsRegion.value(), '', fetch, new URL(`http://${tasks}`)),
    async selection() {
      const state = await portal('selection', AbortSignal.timeout(5000)) as {selection: ModelSelection; ready: boolean};
      if (!state.ready) throw new HttpsError('failed-precondition', 'Add an API key in the local Slip Debugger settings');
      return state.selection;
    },
    async provider(selection: ModelSelection, signal: AbortSignal, task: Pick<SlipTask, 'id' | 'attempts'>) {
      return slipModel(recordModelOutputs(await modelClient(selection, signal), pool, task));
    },
  };
}
