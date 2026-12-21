/** A remote PTY number can be reused after a host restart. The data channel belongs to one run in this page. */
export type PtyTarget = number | { id: number; localChannel: number };

export const ptyTarget = (id: number, localChannel?: number): PtyTarget =>
  localChannel === undefined ? id : { id, localChannel };

export const ptyArgs = (target: PtyTarget) =>
  typeof target === "number" ? { id: target } : { id: target.id, localChannel: target.localChannel };
