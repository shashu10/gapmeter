export class EngineError extends Error {
  readonly engineId: string;

  constructor(name: string, engineId: string, message: string) {
    super(message);
    this.name = name;
    this.engineId = engineId;
  }
}

export class EngineConfigurationError extends EngineError {
  constructor(engineId: string, message: string) {
    super("EngineConfigurationError", engineId, message);
  }
}

export class EngineProfileError extends Error {
  readonly profilePath: string;

  constructor(profilePath: string, message: string) {
    super(message);
    this.name = "EngineProfileError";
    this.profilePath = profilePath;
  }
}

export class EngineRequestError extends EngineError {
  constructor(engineId: string, message: string) {
    super("EngineRequestError", engineId, message);
  }
}

export class EngineResponseError extends EngineError {
  constructor(engineId: string, message: string) {
    super("EngineResponseError", engineId, message);
  }
}

export class EngineTransportError extends EngineError {
  readonly endpoint: string;

  constructor(engineId: string, endpoint: string, message: string) {
    super("EngineTransportError", engineId, message);
    this.endpoint = endpoint;
  }
}

export class EngineHttpError extends EngineError {
  readonly status: number;
  readonly statusText: string;
  readonly endpoint: string;
  readonly responseBody?: string;

  constructor(options: {
    engineId: string;
    status: number;
    statusText: string;
    endpoint: string;
    responseBody?: string;
  }) {
    const detail = options.responseBody ? `: ${options.responseBody}` : "";
    super(
      "EngineHttpError",
      options.engineId,
      `Engine ${options.engineId} request failed with HTTP ${options.status} ${options.statusText}${detail}`,
    );
    this.status = options.status;
    this.statusText = options.statusText;
    this.endpoint = options.endpoint;
    this.responseBody = options.responseBody;
  }
}
