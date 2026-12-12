// AppRegion: which version of a company's apps is live, kept near its
// visitors (one object per company and region). Nothing asks it yet. The
// class and its migration are deployed first, on their own, because a
// Worker can't be rolled back to a version from before a Durable Object
// migration: the code that uses it then has a version to go back to.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../../platform/types";

export class AppRegion extends DurableObject<Env> {}
