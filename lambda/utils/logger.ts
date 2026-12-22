export type LambdaLogContext = Record<string, unknown>;

export type LambdaLogger = {
  info(message: string, context?: LambdaLogContext): void;
  warn(message: string, context?: LambdaLogContext): void;
  error(message: string, context?: LambdaLogContext): void;
  debug(message: string, context?: LambdaLogContext): void;
};

function serializeContext(
  context?: LambdaLogContext,
): LambdaLogContext | undefined {
  if (!context) {
    return undefined;
  }

  const serialized: LambdaLogContext = {};
  for (const [key, value] of Object.entries(context)) {
    if (value instanceof Error) {
      serialized[key] = {
        name: value.name,
        message: value.message,
        stack: value.stack,
      };
      continue;
    }
    serialized[key] = value;
  }
  return serialized;
}

function writeLog(
  level: "info" | "warn" | "error" | "debug",
  serviceName: string,
  message: string,
  context?: LambdaLogContext,
): void {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: serviceName,
    message,
    ...serializeContext(context),
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
    return;
  }
  if (level === "warn") {
    console.warn(line);
    return;
  }
  if (level === "debug") {
    console.debug(line);
    return;
  }
  console.log(line);
}

export function createLambdaLogger(serviceName: string): LambdaLogger {
  return {
    info: (message, context) => writeLog("info", serviceName, message, context),
    warn: (message, context) => writeLog("warn", serviceName, message, context),
    error: (message, context) =>
      writeLog("error", serviceName, message, context),
    debug: (message, context) =>
      writeLog("debug", serviceName, message, context),
  };
}
