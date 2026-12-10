import { RoomOrchestrator as SharedRoomOrchestrator } from '../shared/orchestrator.js';
import { generateCompletion } from './llm.js';
import { SERVER_ALLOWED_PROVIDERS, validateBaseUrl } from './security.js';

export class RoomOrchestrator extends SharedRoomOrchestrator {
  constructor(initialSettings = {}, options = {}) {
    super(initialSettings, {
      completionFn: generateCompletion,
      validateUrlFn: (url) => validateBaseUrl(url, { loopbackOnly: false }),
      allowedProviders: SERVER_ALLOWED_PROVIDERS,
      ...options,
    });
  }
}
