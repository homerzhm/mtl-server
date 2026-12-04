import {InvalidModelResponse, JsonGeneration, ModelClient, ModelSelection} from '../shared/llm/client';
import {ResponsesProvider, responsesClient, VertexServing, vertexClient} from '../shared/llm/providers';
import {GoogleRequest, readJson} from '../shared/transport';
import {apiKeyRequest, vertexRequest} from '../shared/llm/transport';
import {reviewInstruction, SlipModelProvider, transcriptionInstruction} from './model';
import {InvalidPreview, reviewSchema, transcriptSchema} from './preview';

export function slipModel(client: ModelClient): SlipModelProvider {
  async function generate(request: Omit<JsonGeneration, 'maxOutputTokens'>) {
    try { return await client.generateJson({...request, maxOutputTokens: 12288}); }
    catch (error) {
      if (error instanceof InvalidModelResponse) throw new InvalidPreview();
      throw error;
    }
  }
  return {
    transcribe: (data, signal) => generate({
      instructions: transcriptionInstruction, inputs: [{type: 'jpeg', data}],
      schema: {name: 'order_slip_transcript', definition: transcriptSchema}, signal,
    }),
    review: (data, sources, catalog, signal) => generate({
      instructions: reviewInstruction,
      inputs: [{type: 'text', text: JSON.stringify({sources, catalog})}, {type: 'jpeg', data}],
      schema: {name: 'order_slip_review', definition: reviewSchema}, signal,
    }),
  };
}

export async function createProvider(selection: ModelSelection, project: string, google: GoogleRequest,
  getSecretName: (provider: ResponsesProvider) => string, signal: AbortSignal,
  getVertexServing: () => VertexServing): Promise<SlipModelProvider> {
  if (selection.provider === 'vertex') {
    return slipModel(vertexClient(project, selection.model, vertexRequest(google), getVertexServing()));
  }
  const secretUrl = `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${getSecretName(selection.provider)}/versions/latest:access`;
  const secret = await readJson(await google(secretUrl, {signal})) as {payload?: {data?: string}};
  const key = Buffer.from(secret.payload?.data ?? '', 'base64').toString().trim();
  if (!key) throw new Error('Missing slip model credential');
  return slipModel(responsesClient(selection.provider, selection.model, apiKeyRequest(key)));
}
