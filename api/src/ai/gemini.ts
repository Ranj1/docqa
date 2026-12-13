import { GoogleGenAI } from '@google/genai';
import { config } from '../config/env.js';

let client: GoogleGenAI | undefined;

/** One Gemini client for the whole app, created on first use. */
export function gemini(): GoogleGenAI {
  client ??= new GoogleGenAI({ apiKey: config.ai.geminiApiKey });
  return client;
}
