import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";

/**
 * Signs release tags the way `git tag -s` does with an SSH key, so GitHub verifies them.
 *
 * GitHub signs nothing for an App's tags and an App can't register a key, so the signature is checked against a
 * signing key on a user account: `email` is a verified address of that account, and the tag shows as signed by it.
 */
export type TagSigner = { name: string; email: string; key: KeyObject; publicKey: Buffer };

/** SSH wire format: a length, then the bytes. */
function field(data: Buffer | string): Buffer {
  const bytes = Buffer.from(data);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** An unencrypted OpenSSH ed25519 private key, as `ssh-keygen -t ed25519 -N ''` writes it; null for anything else. */
export function parseSshKey(text: string): Pick<TagSigner, "key" | "publicKey"> | null {
  try {
    const blob = Buffer.from(text.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
    const magic = "openssh-key-v1\0";
    if (blob.subarray(0, magic.length).toString("latin1") !== magic) return null;
    let at = magic.length;
    const next = (from: Buffer = blob) => {
      const length = from.readUInt32BE(at);
      at += 4 + length;
      return from.subarray(at - length, at);
    };
    if (next().toString() !== "none") return null; // encrypted with a passphrase
    next(); // kdf name
    next(); // kdf options
    at += 4; // number of keys
    const publicKey = next();
    const secret = next();
    at = 8; // two check integers
    if (next(secret).toString() !== "ssh-ed25519") return null;
    next(secret); // the public half
    const seed = next(secret).subarray(0, 32);
    const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
    return { key, publicKey: Buffer.from(publicKey) };
  } catch {
    return null;
  }
}

/** An SSH signature over `payload` in git's namespace, armoured as `ssh-keygen -Y sign -n git` writes it. */
function sshSignature(signer: TagSigner, payload: string): string {
  const scope = [field("git"), field(""), field("sha512")];
  const signed = Buffer.concat([Buffer.from("SSHSIG"), ...scope, field(createHash("sha512").update(payload).digest())]);
  const signature = Buffer.concat([field("ssh-ed25519"), field(sign(null, signed, signer.key))]);
  const blob = Buffer.concat([Buffer.from("SSHSIG"), Buffer.from([0, 0, 0, 1]), field(signer.publicKey), ...scope, field(signature)]);
  return `-----BEGIN SSH SIGNATURE-----\n${blob.toString("base64").replace(/.{70}(?=.)/g, "$&\n")}\n-----END SSH SIGNATURE-----\n`;
}

/** The exact bytes git signs for an annotated tag of a commit. `date` has no fraction, as GitHub stores seconds. */
export function tagPayload(tag: string, sha: string, message: string, tagger: { name: string; email: string; date: string }): string {
  return `object ${sha}\ntype commit\ntag ${tag}\ntagger ${tagger.name} <${tagger.email}> ${Date.parse(tagger.date) / 1000} +0000\n\n${message}\n`;
}

/**
 * The tagger and message to send GitHub's tag API for a signed tag. GitHub writes the object from these fields, and a
 * tag's signature is the end of its message, so the object it stores is byte for byte the one signed here.
 */
export function signedTag(signer: TagSigner, tag: string, sha: string, message: string, now: number) {
  const tagger = { name: signer.name, email: signer.email, date: new Date(Math.floor(now / 1000) * 1000).toISOString().replace(".000Z", "Z") };
  return { tagger, message: `${message}\n${sshSignature(signer, tagPayload(tag, sha, message, tagger))}` };
}
