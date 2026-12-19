/* tslint:disable */
/* eslint-disable */

/**
 * The X Chat encryption SDK for JavaScript (crypto-only WASM layer).
 *
 * Provides all cryptographic operations: key generation, encrypt/decrypt,
 * sign/verify. Juicebox key-storage lifecycle (setup/unlock/delete/changePin)
 * is handled by the JS wrapper in `js/chat.js`, which calls `exportKeys()` /
 * `importKeys()` to shuttle raw key bytes across the boundary.
 */
export class Chat {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Verify and store conversation key records.
     */
    addConversationKeys(records: any): void;
    /**
     * Add users' public keys to the store `setSigningKeys` sets, as
     * `addSigningKeys` adds entries. `records` is an object mapping each
     * user id to the array of records `GET /2/users/{id}/public_keys`
     * returns for that user, as the X API sends them: each field under its
     * snake_case or camelCase name, the key version a string or a number,
     * and any other field ignored. A record without a key version, an
     * identity key or a signing key is left out; `undefined` or `null`
     * adds nothing.
     *
     * The decrypt calls verify with the stored keys when they are passed
     * none, and `prepareConversationKeyChange`, `prepareGroupCreate`,
     * `prepareGroupMembersChange` and `prepareGroupMembersRemove` read
     * their members' identity keys from them when they are passed no
     * `publicKeys`.
     */
    addPublicKeys(records: any): void;
    /**
     * Add signing keys to the store `setSigningKeys` sets, keeping the keys
     * it holds (same array shape as `setSigningKeys`): an entry replaces
     * the stored entry of the same user and key version, and any other is
     * added.
     */
    addSigningKeys(signing_keys: any): void;
    /**
     * Decrypt a group title or description the X API returns for a
     * conversation. Group changes in events need no call of their own:
     * `decryptEvent` returns them decrypted.
     */
    decrypt(ciphertext_b64: string, conversation_key: Uint8Array): string;
    /**
     * Decrypt an encrypted conversation key (ECIES).
     */
    decryptConversationKey(encrypted_key_b64: string): Uint8Array;
    /**
     * Decrypt a raw webhook event payload.
     *
     * Takes a single params object: `eventB64`, the base64 event;
     * `conversationKeys`, a plain `version → key bytes` map — the `.keys`
     * property of the object returned by `decryptEvents` or
     * `extractConversationKeys`, or `{}` for events without message
     * contents (an empty map also falls back to the opt-in key cache); and
     * optional `signingKeys`, an array of `{ userId, publicKeyVersion,
     * publicKey, identityPublicKey, identityPublicKeySignature }` objects.
     * Signing keys are filtered to the event's sender and the SDK picks the
     * matching version automatically; omitting them falls back to the keys
     * stored via `setSigningKeys`. Under the default reject-unverified
     * policy no signing keys from either source makes every signed event
     * throw; only after `setRejectUnverified(false)` are such events
     * returned with `verified: false`. Unencrypted messages (no
     * `conversationKeyVersion`) are returned with `verified: false` when the
     * conversation is not known to be encrypted or when they predate when the
     * conversation became encrypted; messages sent unencrypted after a
     * conversation became encrypted throw a `ChatXdkError` of kind
     * `'verification'` (call `setRejectUnverified(false)` to read them, which
     * turns off signature verification for all events). A member removal's
     * title and description, re-encrypted under the new key, aren't changes:
     * they throw an invalid-input error under either policy.
     *
     * A key change that verifies is recorded as `decryptEvents` records it:
     * its version is the conversation's newest verified one unless a newer
     * is known, and while the key cache is on its key is cached.
     */
    decryptEvent(params: any): any;
    /**
     * Decrypt multiple events in batch.
     *
     * This is the recommended API for decrypting messages. It:
     * 1. Extracts conversation keys from any KeyChange events
     * 2. For each message, finds the correct signing key by matching userId + version
     * 3. Decrypts the message using the appropriate conversation key
     *
     * Takes a single params object: `events`, the raw base64 events, and
     * optional `signingKeys`, an array of `{ userId, publicKeyVersion,
     * publicKey, identityPublicKey, identityPublicKeySignature }` objects for
     * ALL participants in the conversation (pass the X API response
     * through), the members who signed the batch's key changes included.
     * Omitting `signingKeys` falls back to the keys stored via
     * `setSigningKeys`, `addSigningKeys` and `addPublicKeys`.
     *
     * Returns `{ events, conversationKeys, errors, unverifiedKeyChanges,
     * undecryptableKeyChanges, rejectedSigningKeys, missingSigningKeys }`.
     * A member removal's title and description, re-encrypted under the new
     * key, aren't changes: they land in `errors`. Like `errors`, the last
     * four are objects keyed by index. `unverifiedKeyChanges` holds, by its
     * index in `events`, each key change whose signature did not verify:
     * why, the sender and signing-key version to fetch, and whether its key
     * was dropped. `undecryptableKeyChanges` holds, by its index in
     * `events`, each key change whose key this chat could not decrypt, and
     * why. `rejectedSigningKeys` holds, by its index in the signing keys,
     * each one left out because its identity binding does not verify.
     * `missingSigningKeys` holds, by its index in `events`, the sender and
     * signing-key version of each signed event whose sender's signing key
     * was not among the keys the call verified with: `missingPublicKeys`
     * reads the users to fetch keys for from it.
     */
    decryptEvents(params: any): any;
    /**
     * Decrypt an encrypted file, as downloaded.
     *
     * Takes a single params object: `encrypted` (Uint8Array); `eventB64`,
     * the event of the message that carries the file; optional
     * `conversationKeys`, the conversation's key map, as passed to
     * `decryptEvent` (a map that is passed must hold the key for the
     * message's version; omitted, `null` or `{}`, the conversation's keys
     * come from the opt-in key cache); and `mediaHashKey`, the file's media
     * hash key from the decrypted message: a media attachment, a link
     * card's banner or favicon, or media quoted in its reply preview.
     * Errors say what to pass instead.
     */
    decryptFile(params: any): Uint8Array;
    /**
     * Decrypt a file encrypted under a key you already hold, as downloaded,
     * such as a group's avatar image under the conversation key for the
     * version its avatar change names.
     *
     * Takes a single params object: `encrypted` (Uint8Array) and `key`, the
     * raw 32-byte key the file was encrypted under (Uint8Array). A key that
     * is not 32 bytes fails with kind `invalidInput`, and bytes that are not
     * the complete file encrypted under the key with kind `decryption`.
     */
    decryptFileWithKey(params: any): Uint8Array;
    /**
     * Encrypt a reaction-add.
     *
     * Takes a single params object with camelCase keys: required `emoji`,
     * plus `targetEvent` — the base64 raw event being reacted to, from which
     * the conversation id and target sequence id are derived — or explicit
     * `conversationId` / `targetMessageSequenceId` overrides. `senderId`,
     * `signingKeyVersion`, `conversationKey` (Uint8Array), and
     * `conversationKeyVersion` resolve from the session identity and key
     * cache when omitted. The same shape works for `encryptRemoveReaction`.
     * The SDK generates the message id and returns it as `messageId` on the
     * result.
     */
    encryptAddReaction(params: any): any;
    /**
     * Encrypt a message edit.
     *
     * Takes a single params object with camelCase keys: `updatedText`,
     * plus `targetEvent` — the base64 raw event being edited, from which the
     * conversation id, the target sequence id and, for a v1 edit, the
     * target message id are derived — or explicit `conversationId` /
     * `targetMessageSequenceId` / `targetMessageId` overrides; a v1 edit
     * built without `targetEvent` needs `targetMessageId`, and with
     * `targetEvent` one other than the id the event carries fails with an
     * invalid-input error. `entities`
     * (array of `[start, end, "type"]` tuples) describes the replacement
     * text; `senderId`, `signingKeyVersion`, `conversationKey` (Uint8Array),
     * and `conversationKeyVersion` resolve from the session identity and key
     * cache when omitted. The SDK generates the message id and returns it as
     * `messageId` on the result.
     */
    encryptEdit(params: any): any;
    /**
     * Encrypt a file of an outgoing message, after the message is built.
     *
     * Takes a single params object: `file` (Uint8Array); `eventB64`, the
     * `eventB64` of the payload `encryptMessage` or `encryptReply` returned
     * for the message carrying the file; `mediaHashKey`, the media hash key
     * the file's upload started with, as listed in the message's
     * attachments; and optionally `conversationKey` with
     * `conversationKeyVersion`, the key the message was encrypted under,
     * resolved from the key cache when both are omitted. The SDK finds that
     * attachment and encrypts the file under its key. Upload the result
     * under the same media hash key; its size is
     * `encryptedFileSize(file.length)`. Errors say what to pass instead.
     */
    encryptFile(params: any): Uint8Array;
    /**
     * Encrypt a file under a key you already hold, rather than from a
     * message: a group's avatar image under the conversation key whose
     * version is signed next to the avatar URL, or an app's own files at
     * rest.
     *
     * Takes a single params object: `file` (Uint8Array) and `key`, the raw
     * 32-byte key to encrypt it under (Uint8Array), such as a conversation
     * key. The file is encrypted under the key itself, in the format
     * `encryptFile` writes; its size is `encryptedFileSize(file.length)`. A
     * key that is not 32 bytes fails with kind `invalidInput`.
     */
    encryptFileWithKey(params: any): Uint8Array;
    /**
     * Encrypt a forward of an existing message for the X API.
     *
     * Takes a single params object with camelCase keys: required
     * `conversationId` and `forwardedText` (the full text of the message
     * being forwarded; `""` when it has none), plus optional
     * `forwardedEntities` (into `forwardedText`), `text` (a comment) and
     * `entities` (into `text`), `attachments` (the original's attachments,
     * each file uploaded again to this conversation), the identity and key
     * fields of `encryptMessage`, `shouldNotify`, and `ttlMsec`. Its id and
     * files work as for `encryptMessage`.
     */
    encryptForward(params: any): any;
    /**
     * Encrypt a text message for the X API.
     *
     * Takes a single params object with camelCase keys: required
     * `conversationId` and `text`, plus optional `senderId` /
     * `signingKeyVersion` (resolved from the session identity set via
     * `setIdentity` when omitted), `conversationKey` (Uint8Array) /
     * `conversationKeyVersion` (resolved from the opt-in key cache when
     * omitted), `entities` (array of `[start, end, "type"]` tuples),
     * `attachments` (array of attachment objects), `quickReply` (the same
     * shape decrypted text content carries), `ctas` (array of
     * `{ label, url }` call-to-action buttons), `shouldNotify`, and `ttlMsec`.
     *
     * The message id comes back as `messageId` on the result. A v1 message
     * with files takes an id derived from its files, so building it again
     * gives the same id; other messages take a random id. Encrypt each file
     * afterwards with `encryptFile` or `fileEncryptor` and the result's
     * `eventB64`.
     */
    encryptMessage(params: any): any;
    /**
     * Encrypt a reaction-remove.
     *
     * Takes the same params object shape as `encryptAddReaction`.
     */
    encryptRemoveReaction(params: any): any;
    /**
     * Encrypt a reply message for the X API.
     *
     * Takes a single params object: the same fields as `encryptMessage` plus
     * `replyToEvent` — the base64 raw signed event being replied to, from
     * which the reply preview (sequence id, message id, sender, text,
     * entities, attachments) is derived — with optional `replyToEditEvent`,
     * `replyToCkces` (base64 raw key-change events needed to decrypt the
     * original), and explicit `replyToSequenceId`, `replyToMessageId`,
     * `replyToSenderId`, `replyToText`, `replyToEntities`,
     * `replyToAttachments` overrides for callers that no longer hold the raw
     * event; such a reply needs `replyToMessageId`, as recipients treat a v1
     * reply that names no original as invalid. With `replyToEvent`, a
     * `replyToMessageId` other than the id the event carries fails with an
     * invalid-input error. The reply's id and files work as in
     * `encryptMessage`.
     */
    encryptReply(params: any): any;
    /**
     * Export private keys as raw bytes (`Uint8Array`).
     */
    exportKeys(): Uint8Array;
    /**
     * Extract and decrypt conversation keys from raw KeyChange event strings.
     *
     * Returns a `ConversationKeyResult` with:
     * - `keys`: Object mapping key version strings to `Uint8Array`
     *   conversation keys; a version that key changes of more than one
     *   conversation carry is left out
     * - `keysByConversation`: Object mapping each conversation id to that
     *   conversation's `keys`
     * - `latestVersion`: The highest key version when every event belongs
     *   to one conversation, null when they belong to more than one;
     *   signatures are not checked
     * - `latestVersions`: Object mapping each conversation id to its highest
     *   key version; signatures are not checked
     */
    extractConversationKeys(events: string[]): any;
    /**
     * Create an incremental decryptor for an encrypted file too large to
     * hold in memory. Takes the params of `decryptFile` apart from
     * `encrypted`, which is fed to the decryptor, and reads the key cache
     * as `decryptFile` does when `conversationKeys` is omitted.
     */
    fileDecryptor(params: any): FileDecryptor;
    /**
     * Create an incremental encryptor for a file too large to hold in
     * memory. Takes the params of `encryptFile` apart from `file`, which is
     * fed to the encryptor.
     */
    fileEncryptor(params: any): FileEncryptor;
    /**
     * Generate new keypairs and return the registration payload.
     */
    generateKeypairs(): any;
    /**
     * Get the fingerprint of the loaded identity public key.
     *
     * Returns a URL-safe base64 string that users can compare
     * out-of-band (e.g. in person or over a trusted channel) to
     * verify key authenticity.
     */
    getPublicKeyFingerprint(): string;
    /**
     * Get current public keys.
     */
    getPublicKeys(): any;
    /**
     * Returns `true` when the identity key is loaded (sufficient for decryption).
     */
    hasIdentityKey(): boolean;
    /**
     * Import private keys: `{ keys, signingKeyVersion? }`, where `keys` is
     * the `Uint8Array` `exportKeys` returned. The SDK's copy of the bytes is
     * zeroized after import. When `signingKeyVersion` is given it also
     * records the public key version the keys were registered under
     * (participant-key filtering plus the session `signingKeyVersion`).
     */
    importKeys(params: any): void;
    /**
     * Returns `true` when both identity and signing keys are loaded.
     */
    isUnlocked(): boolean;
    /**
     * Clear keys from memory.
     */
    lock(): void;
    /**
     * Report whether the loaded identity public key is the key in
     * `publicKeyB64`.
     *
     * The X API returns the identity public key in SPKI/DER encoding while
     * `getPublicKeys` returns the raw SEC1 point; this accepts either
     * encoding, so use it to check whether the keys on this device belong
     * to a key registered to the account.
     */
    matchesRegisteredKey(public_key_b64: string): boolean;
    /**
     * The users whose public keys a `decryptEvents` result was missing:
     * the sender of each event in the result's `missingSigningKeys`, once
     * each, in batch order. Fetch their keys, add them with
     * `addPublicKeys`, and decrypt the batch again.
     *
     * A key this call returned a user for is not asked for again for a
     * minute unless it arrives, so a lookup that did not bring the key is
     * not repeated with every batch.
     */
    missingPublicKeys(result: any): string[];
    /**
     * Create a new Chat instance.
     */
    constructor();
    /**
     * Sign archiving or unarchiving a conversation, group or one-to-one.
     *
     * Takes a single params object with camelCase keys: `conversationId`,
     * `archived` (`true` signs an archive, `false` an unarchive), plus
     * optional `senderId` / `signingKeyVersion` (resolved from the session
     * identity when omitted). Returns the request's `actionSignatures`,
     * shaped as `prepareMessageDelete` returns them.
     */
    prepareConversationArchive(params: any): any;
    /**
     * Sign deleting a conversation, group or one-to-one, for the signer alone.
     *
     * Takes a single params object with camelCase keys: `conversationId`, plus
     * optional `senderId` / `signingKeyVersion` (resolved from the session
     * identity when omitted). Returns the request's `actionSignatures`,
     * shaped as `prepareMessageDelete` returns them.
     */
    prepareConversationDelete(params: any): any;
    /**
     * Prepare a signed conversation-key change, ready to send to the X API.
     *
     * Takes a single params object with camelCase keys: `publicKeys` (the
     * flat array of public keys — self plus recipients — from the X API),
     * plus optional `senderId` / `signingKeyVersion` (resolved from the
     * session identity when omitted) and `conversationId`. Omit
     * `conversationId` for a one-to-one and it is derived from the two
     * participants; pass the existing id for a group key rotation.
     *
     * With `publicKeys` omitted, `null` or empty, the participants' identity
     * keys come from the stored public keys (`addPublicKeys`): of
     * `memberIds`, the user ids of every participant, the sender included,
     * or of the two users of a one-to-one `conversationId`. Only a stored
     * key whose identity binding verifies is used, and the call throws an
     * invalid-input error naming each participant who has none. The other
     * prepare calls that make a conversation key read the store the same
     * way for the members their params name.
     *
     * Returns `{ conversationId, conversationKey, conversationKeyVersion,
     * conversationParticipantKeys, actionSignatures }`. While the key cache
     * is on (`setCacheKeys`), the call caches the new key as the
     * conversation's newest key, as every prepare call that makes a
     * conversation key does.
     */
    prepareConversationKeyChange(params: any): any;
    /**
     * Sign muting or unmuting a conversation, group or one-to-one, for the
     * signer alone.
     *
     * Takes a single params object with camelCase keys: `conversationId`,
     * `muted` (`true` signs a mute, `false` an unmute), plus optional
     * `senderId` / `signingKeyVersion` (resolved from the session identity
     * when omitted). Returns the request's `actionSignatures`, shaped as
     * `prepareMessageDelete` returns them.
     */
    prepareConversationMute(params: any): any;
    /**
     * Sign adding group admins.
     */
    prepareGroupAdminsAdd(params: any): any;
    /**
     * Sign removing group admins.
     */
    prepareGroupAdminsRemove(params: any): any;
    /**
     * Sign a group avatar change: `newAvatarUrl`, the avatar image's media
     * URL, as is, and `conversationKeyVersion`, the version of the key the
     * image is encrypted under. With `conversationKeyVersion` omitted,
     * `null` or empty, the change signs the version of the conversation's
     * newest key in the opt-in key cache, and throws an invalid-state error
     * when no key is cached. Returns `{ actionSignatures }`.
     */
    prepareGroupAvatarChange(params: any): any;
    /**
     * Prepare a signed group create, ready to send to the X API.
     *
     * Takes a single params object with camelCase keys: `publicKeys` (for
     * the new roster; omitted, `null` or empty, the stored public keys of
     * `memberIds` and `adminIds`), `conversationId`, `memberIds`,
     * `adminIds`, plus optional `senderId` / `signingKeyVersion` (resolved
     * from the session identity when omitted), `title` (plaintext,
     * encrypted under the new conversation key), and `ttlMsec`. Emits two
     * action signatures (a conversation-key change and the group create).
     * Returns the same shape as [`Chat::prepare_conversation_key_change`],
     * plus `encryptedTitle` for a title the params set. A create sets no
     * avatar; set it afterwards with `prepareGroupAvatarChange`. While the
     * key cache is on, the call caches the new key as the conversation's
     * newest key.
     */
    prepareGroupCreate(params: any): any;
    /**
     * Encrypt a new group description under the conversation key and sign
     * the change; shaped as `prepareGroupTitleChange`.
     */
    prepareGroupDescriptionChange(params: any): any;
    /**
     * Sign disabling a group invite. `disabledBy` defaults to the sender.
     */
    prepareGroupInviteDisable(params: any): any;
    /**
     * Sign enabling a group invite. An omitted expiry or affiliate signs `null`.
     */
    prepareGroupInviteEnable(params: any): any;
    /**
     * Sign rejecting group join requests.
     */
    prepareGroupJoinReject(params: any): any;
    /**
     * Sign a request to join a group. `requestingUserId` defaults to the sender.
     */
    prepareGroupJoinRequest(params: any): any;
    /**
     * Sign leaving a group: a removal of the sender, an admin add when
     * `promoteAdminId` is set, and a conversation delete. Does not rotate
     * the key.
     */
    prepareGroupLeave(params: any): any;
    /**
     * Prepare a signed group member-add change, ready to send to the X API.
     *
     * Takes a single params object with camelCase keys: `publicKeys` (for
     * the updated roster; omitted, `null` or empty, the stored public keys
     * of `currentMemberIds` and `newMemberIds`), `conversationId`,
     * `newMemberIds`, `currentMemberIds`, `currentAdminIds`,
     * `currentPendingMemberIds`, plus optional `senderId` /
     * `signingKeyVersion` (resolved from the session identity when
     * omitted), `currentTitle` and `currentDescription` (plaintext,
     * encrypted under the new conversation key), `currentAvatarUrl` (the
     * avatar's media URL, signed as is), `currentTtlMsec`, and
     * `currentScreenCaptureBlockingEnabled`. Returns the same shape as
     * [`Chat::prepare_conversation_key_change`], plus `encryptedTitle` and
     * `encryptedDescription` for a title and description the params set.
     * While the key cache is on, the call caches the new key as the
     * conversation's newest key.
     */
    prepareGroupMembersChange(params: any): any;
    /**
     * Sign a group member removal and rotate the conversation key for the
     * members who stay.
     *
     * `publicKeys` are the identity keys of the members who stay; omitted,
     * `null` or empty, they are the stored public keys (`addPublicKeys`) of
     * `remainingMemberIds`, the user ids of the members who stay. The
     * result carries the new key and the action signatures: the removal,
     * which names the new key version, a title and a description change for
     * each one the params set, re-encrypted under the new key, and the key
     * change. While the key cache is on (`setCacheKeys`), the call caches
     * the new key as the conversation's newest key.
     */
    prepareGroupMembersRemove(params: any): any;
    /**
     * Encrypt a new group title under the conversation key and sign the
     * change. `newTitle` is plaintext; `conversationKey` /
     * `conversationKeyVersion` resolve from the key cache when omitted.
     * Returns `{ encryptedValue, conversationKeyVersion, actionSignatures }`.
     */
    prepareGroupTitleChange(params: any): any;
    /**
     * Build the signed action for marking a conversation read.
     *
     * Takes a single params object with camelCase keys: `conversationId`,
     * `seenUntilSequenceId` (the sequence id of the newest event read), plus
     * optional `seenAtMsec` (when it was read, in milliseconds since the
     * Unix epoch; the current time when omitted) and `senderId` /
     * `signingKeyVersion` (resolved from the session identity when omitted).
     * Returns the mark-read request's `actionSignatures`, shaped as
     * `prepareMessageDelete` returns them. The SDK generates the action's
     * message id (`messageId` on the entry).
     */
    prepareMarkConversationRead(params: any): any;
    /**
     * Build the signed action for deleting messages from a conversation.
     *
     * Takes a single params object with camelCase keys: `conversationId`,
     * `sequenceIds` (array of message sequence ids), `deleteForAll`
     * (boolean: every participant vs only the caller's view), plus optional
     * `senderId` / `signingKeyVersion` (resolved from the session identity
     * when omitted). Returns the request's `actionSignatures`, one entry
     * with its signature nested under `messageEventSignature`; the SDK
     * generates the action's message id (`messageId` on the entry).
     */
    prepareMessageDelete(params: any): any;
    /**
     * Sign a message-TTL change. The signature covers `ttlMsec` only.
     */
    prepareMessageTtlChange(params: any): any;
    /**
     * Sign clearing a conversation's message TTL.
     */
    prepareMessageTtlRemove(params: any): any;
    /**
     * Sign one screen-capture setting. `change` is `blockingEnabled`,
     * `blockingDisabled`, `detectionEnabled`, or `detectionDisabled`.
     */
    prepareScreenCapture(params: any): any;
    /**
     * Recover from a send problem (`conversationKeyOutOfDate` or
     * `recipientKeyChanged`).
     */
    recoverSend(params: any): any;
    /**
     * Enable or disable the conversation-key cache (off by default).
     *
     * While enabled, the cache keeps, per conversation, the key of every key
     * change whose signature verified in `decryptEvents` or `decryptEvent`,
     * and the key of every key change this chat prepared
     * (`prepareConversationKeyChange`, `prepareGroupCreate`,
     * `prepareGroupMembersChange` or `prepareGroupMembersRemove`). A call
     * that omits its conversation key reads it from there: the encrypt
     * methods and the title, description and avatar changes use the
     * conversation's newest key, and `decryptEvent`, `decryptFile` and
     * `fileDecryptor` the key at the version the event names. Disabling
     * clears the cache.
     *
     * A prepared key is cached when the prepare call returns, before its
     * request is sent. If the X API rejects the request, no one else holds
     * that key: prepare the change again, or pass the key to encrypt with
     * explicitly, until a newer key change verifies.
     */
    setCacheKeys(enabled: boolean): void;
    /**
     * Set the session identity: `{ userId, signingKeyVersion, clientAppId? }`.
     * Passing `clientAppId` turns on connected-app mode for non-self 1:1 and group sends, actions, and key changes.
     */
    setIdentity(params: any): void;
    /**
     * When enabled — the default — `decryptEvent` and `decryptEvents` reject
     * any signed event whose signature cannot be verified (invalid, missing,
     * or no matching signing key). Unencrypted messages (no
     * `conversationKeyVersion`) are returned with `verified: false` when the
     * conversation is not known to be encrypted or when they predate when the
     * conversation became encrypted. Messages sent unencrypted after a
     * conversation became encrypted are rejected by default; call
     * `setRejectUnverified(false)` to read them, which turns off signature
     * verification for all events.
     */
    setRejectUnverified(reject: boolean): void;
    /**
     * Store signing keys to use when a decrypt call omits its `signingKeys`
     * argument (same array shape as `decryptEvents`). Only this call,
     * `addSigningKeys` and `addPublicKeys` populate the store — a key
     * carried inside an event is never trusted for verification. Each call
     * replaces the previous set; `addSigningKeys` and `addPublicKeys` keep
     * it.
     */
    setSigningKeys(signing_keys: any): void;
    /**
     * Sign data. Returns raw signature bytes (`Uint8Array`).
     */
    sign(data: Uint8Array): Uint8Array;
    /**
     * Verify a signature.
     */
    verify(public_key_b64: string, signature: Uint8Array, data: Uint8Array): boolean;
    /**
     * Verify that a signing key is authentically bound to an identity key.
     *
     * Call this when you receive another user's public keys from the X API
     * to detect server-side key substitution. All inputs are base64.
     */
    verifyKeyBinding(identity_public_key_b64: string, signing_public_key_b64: string, identity_public_key_signature_b64: string): boolean;
}

/**
 * Incremental decryptor for one encrypted file.
 *
 * Feed the encrypted bytes with `push`; call `finish` once at end of input.
 * `finish` throws if the file ended before its final frame (truncation), so
 * callers must not treat the bytes as complete until `finish` succeeds.
 */
export class FileDecryptor {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Decrypt the final frame and consume the decryptor.
     */
    finish(): Uint8Array;
    /**
     * Decrypt a chunk of the encrypted file, returning the bytes available
     * so far.
     */
    push(ciphertext: Uint8Array): Uint8Array;
}

/**
 * Incremental encryptor for one file of an outgoing message.
 *
 * Feed the file with `push`; call `finish` once to emit the final frame.
 */
export class FileEncryptor {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Emit the final frame and consume the encryptor.
     */
    finish(): Uint8Array;
    /**
     * Encrypt a chunk of the file, returning the encrypted bytes available
     * so far.
     */
    push(plaintext: Uint8Array): Uint8Array;
}

/**
 * Decode base64 string to bytes.
 *
 * Returns null if the input is not valid base64.
 */
export function base64ToBytes(b64: string): Uint8Array | undefined;

/**
 * Encode bytes to base64 string.
 */
export function bytesToBase64(bytes: Uint8Array): string;

/**
 * Encode bytes to lowercase hex string.
 */
export function bytesToHex(bytes: Uint8Array): string;

/**
 * Detect image dimensions from file bytes.
 *
 * Supports PNG, JPEG, GIF, WebP, and BMP.
 * Returns `{ width, height }` or null.
 */
export function detectImageDimensions(bytes: Uint8Array): any;

/**
 * Detect MIME type from file bytes using magic numbers.
 *
 * Returns the MIME type string (e.g., "image/png", "video/mp4") or null.
 */
export function detectMimeType(bytes: Uint8Array): string | undefined;

/**
 * Return the exact size of a file once encrypted: the size its upload
 * declares before the file is encrypted.
 */
export function encryptedFileSize(plaintext_size: number): number;

/**
 * Decode hex string to bytes.
 *
 * Returns null if the input is not valid hex.
 */
export function hexToBytes(hex: string): Uint8Array | undefined;

/**
 * Initialize panic hook for better error messages in console.
 */
export function init(): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __featureComplete: (a: number, b: number, c: number, d: number) => any;
    readonly __featureSetApiBaseUrl: (a: number, b: number) => void;
    readonly __featureSetDefaultEndpoint: (a: number, b: number) => void;
    readonly __juiceboxClientConfig: (a: number, b: number) => [number, number, number];
    readonly __juiceboxError: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly __validateNewPin: (a: number, b: number) => [number, number];
    readonly __wbg_chat_free: (a: number, b: number) => void;
    readonly __wbg_filedecryptor_free: (a: number, b: number) => void;
    readonly __wbg_fileencryptor_free: (a: number, b: number) => void;
    readonly base64ToBytes: (a: number, b: number) => [number, number];
    readonly bytesToBase64: (a: number, b: number) => [number, number];
    readonly bytesToHex: (a: number, b: number) => [number, number];
    readonly chat___configureFeatures: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly chat___featureStart: (a: number) => any;
    readonly chat_addConversationKeys: (a: number, b: any) => [number, number];
    readonly chat_addPublicKeys: (a: number, b: any) => [number, number];
    readonly chat_addSigningKeys: (a: number, b: any) => [number, number];
    readonly chat_decrypt: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly chat_decryptConversationKey: (a: number, b: number, c: number) => [number, number, number, number];
    readonly chat_decryptEvent: (a: number, b: any) => [number, number, number];
    readonly chat_decryptEvents: (a: number, b: any) => [number, number, number];
    readonly chat_decryptFile: (a: number, b: any) => [number, number, number, number];
    readonly chat_decryptFileWithKey: (a: number, b: any) => [number, number, number, number];
    readonly chat_encryptAddReaction: (a: number, b: any) => [number, number, number];
    readonly chat_encryptEdit: (a: number, b: any) => [number, number, number];
    readonly chat_encryptFile: (a: number, b: any) => [number, number, number, number];
    readonly chat_encryptFileWithKey: (a: number, b: any) => [number, number, number, number];
    readonly chat_encryptForward: (a: number, b: any) => [number, number, number];
    readonly chat_encryptMessage: (a: number, b: any) => [number, number, number];
    readonly chat_encryptRemoveReaction: (a: number, b: any) => [number, number, number];
    readonly chat_encryptReply: (a: number, b: any) => [number, number, number];
    readonly chat_exportKeys: (a: number) => [number, number, number, number];
    readonly chat_extractConversationKeys: (a: number, b: number, c: number) => [number, number, number];
    readonly chat_fileDecryptor: (a: number, b: any) => [number, number, number];
    readonly chat_fileEncryptor: (a: number, b: any) => [number, number, number];
    readonly chat_generateKeypairs: (a: number) => [number, number, number];
    readonly chat_getPublicKeyFingerprint: (a: number) => [number, number, number, number];
    readonly chat_getPublicKeys: (a: number) => [number, number, number];
    readonly chat_hasIdentityKey: (a: number) => number;
    readonly chat_importKeys: (a: number, b: any) => [number, number];
    readonly chat_isUnlocked: (a: number) => number;
    readonly chat_lock: (a: number) => void;
    readonly chat_matchesRegisteredKey: (a: number, b: number, c: number) => [number, number, number];
    readonly chat_missingConversationKeysInEvents: (a: number, b: any) => [number, number, number];
    readonly chat_missingPublicKeys: (a: number, b: any) => [number, number, number, number];
    readonly chat_missingPublicKeysFor: (a: number, b: number, c: number, d: any) => [number, number, number, number];
    readonly chat_missingPublicKeysForConversationKeyRecords: (a: number, b: any) => [number, number, number];
    readonly chat_needsConversationKey: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly chat_needsConversationKeyForEvent: (a: number, b: number, c: number) => [number, number];
    readonly chat_new: () => number;
    readonly chat_prepareConversationArchive: (a: number, b: any) => [number, number, number];
    readonly chat_prepareConversationDelete: (a: number, b: any) => [number, number, number];
    readonly chat_prepareConversationKeyChange: (a: number, b: any) => [number, number, number];
    readonly chat_prepareConversationMute: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupAdminsAdd: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupAdminsRemove: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupAvatarChange: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupCreate: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupDescriptionChange: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupInviteDisable: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupInviteEnable: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupJoinReject: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupJoinRequest: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupLeave: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupMembersChange: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupMembersRemove: (a: number, b: any) => [number, number, number];
    readonly chat_prepareGroupTitleChange: (a: number, b: any) => [number, number, number];
    readonly chat_prepareMarkConversationRead: (a: number, b: any) => [number, number, number];
    readonly chat_prepareMessageDelete: (a: number, b: any) => [number, number, number];
    readonly chat_prepareMessageTtlChange: (a: number, b: any) => [number, number, number];
    readonly chat_prepareMessageTtlRemove: (a: number, b: any) => [number, number, number];
    readonly chat_prepareScreenCapture: (a: number, b: any) => [number, number, number];
    readonly chat_recoverSend: (a: number, b: any) => [number, number, number];
    readonly chat_sendRecoveryFetchPlan: (a: number, b: any) => [number, number, number];
    readonly chat_setCacheKeys: (a: number, b: number) => void;
    readonly chat_setIdentity: (a: number, b: any) => [number, number];
    readonly chat_setRejectUnverified: (a: number, b: number) => void;
    readonly chat_setSigningKeys: (a: number, b: any) => [number, number];
    readonly chat_sign: (a: number, b: number, c: number) => [number, number, number, number];
    readonly chat_verify: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly chat_verifyKeyBinding: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly detectImageDimensions: (a: number, b: number) => any;
    readonly detectMimeType: (a: number, b: number) => [number, number];
    readonly encryptedFileSize: (a: number) => [number, number, number];
    readonly filedecryptor_finish: (a: number) => [number, number, number, number];
    readonly filedecryptor_push: (a: number, b: number, c: number) => [number, number, number, number];
    readonly fileencryptor_finish: (a: number) => [number, number, number, number];
    readonly fileencryptor_push: (a: number, b: number, c: number) => [number, number, number, number];
    readonly hexToBytes: (a: number, b: number) => [number, number];
    readonly __noJuiceboxConfig: () => any;
    readonly __setErrorClass: (a: any) => void;
    readonly init: () => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
