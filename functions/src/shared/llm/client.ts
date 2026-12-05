export type ModelSelection = {provider: 'vertex' | 'openai' | 'deepseek'; model: string};

export type ModelInput = {type: 'text'; text: string} | {type: 'jpeg'; data: Buffer};

export type JsonGeneration = {
  instructions: string;
  inputs: ModelInput[];
  schema: {name: string; definition: object};
  maxOutputTokens: number;
  signal: AbortSignal;
  onOutputText?: (text: string) => void;
};

export interface ModelClient {
  generateJson(request: JsonGeneration): Promise<unknown>;
}

export class InvalidModelResponse extends Error {
  constructor() { super('Invalid structured model response'); }
}
