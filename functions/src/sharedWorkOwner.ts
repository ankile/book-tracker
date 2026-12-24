import {createHash} from "node:crypto";

export function sharedWorkOwnerId(workId: string, uid: string): string {
  return createHash("sha256").update(`${workId}\0${uid}`).digest("hex");
}
