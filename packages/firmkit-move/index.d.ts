/** The kit's format version (sent as x-firmkit-move-version) */
export declare const FIRMKIT_MOVE_VERSION: string;
/** Firmkit's own sites: secret values go to one-time links there only */
export declare const FIRMKIT_ORIGINS: readonly string[];

type Env = Record<string, unknown>;
type Handler = { fetch(request: Request, env: any, ctx: any): Response | Promise<Response>; [key: string]: any };

/** The worker's default export with the kit's routes and the freeze in front of its fetch */
export declare function withFirmkitMove<H extends Handler>(handler: H | H["fetch"]): H;

/** The kit's routes and the freeze; null: the request isn't the kit's */
export declare function firmkitRoute(request: Request, env: Env): Promise<Response | null>;

/** First in each Durable Object class's fetch; null: the request isn't the kit's.
 *  nameOf: the object's name when it is reached by id and the runtime doesn't know it */
export declare function firmkitObject(
  ctx: { storage: any; id?: { toString(): string; name?: string } },
  env: Env,
  request: Request,
  nameOf?: () => unknown | Promise<unknown>
): Promise<Response | null>;
