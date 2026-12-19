/* @ts-self-types="./chat_xdk_wasm.d.ts" */

/**
 * The X Chat encryption SDK for JavaScript (crypto-only WASM layer).
 *
 * Provides all cryptographic operations: key generation, encrypt/decrypt,
 * sign/verify. Juicebox key-storage lifecycle (setup/unlock/delete/changePin)
 * is handled by the JS wrapper in `js/chat.js`, which calls `exportKeys()` /
 * `importKeys()` to shuttle raw key bytes across the boundary.
 */
export class Chat {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        ChatFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_chat_free(ptr, 0);
    }
    /**
     * For this repository's tests: read this chat's feature switches from
     * `endpoint`, within `timeoutMs`, again `refreshMs` after each answer.
     * Call it before the wrapper starts the read. Not API.
     * @param {string} endpoint
     * @param {number} timeout_ms
     * @param {number} refresh_ms
     */
    __configureFeatures(endpoint, timeout_ms, refresh_ms) {
        const ptr0 = passStringToWasm0(endpoint, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.chat___configureFeatures(this.__wbg_ptr, ptr0, len0, timeout_ms, refresh_ms);
    }
    /**
     * Start this chat's reads of the feature switches for its identity:
     * `{ id, url, timeoutMs, maxBytes, delayMs }` for the wrapper to GET,
     * or `undefined` when the chat already reads its identity's URL or
     * takes the answer of a GET in flight. Not API.
     * @returns {any}
     */
    __featureStart() {
        const ret = wasm.chat___featureStart(this.__wbg_ptr);
        return ret;
    }
    /**
     * Verify and store conversation key records.
     * @param {any} records
     */
    addConversationKeys(records) {
        const ret = wasm.chat_addConversationKeys(this.__wbg_ptr, records);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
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
     * @param {any} records
     */
    addPublicKeys(records) {
        const ret = wasm.chat_addPublicKeys(this.__wbg_ptr, records);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Add signing keys to the store `setSigningKeys` sets, keeping the keys
     * it holds (same array shape as `setSigningKeys`): an entry replaces
     * the stored entry of the same user and key version, and any other is
     * added.
     * @param {any} signing_keys
     */
    addSigningKeys(signing_keys) {
        const ret = wasm.chat_addSigningKeys(this.__wbg_ptr, signing_keys);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Decrypt a group title or description the X API returns for a
     * conversation. Group changes in events need no call of their own:
     * `decryptEvent` returns them decrypted.
     * @param {string} ciphertext_b64
     * @param {Uint8Array} conversation_key
     * @returns {string}
     */
    decrypt(ciphertext_b64, conversation_key) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passStringToWasm0(ciphertext_b64, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passArray8ToWasm0(conversation_key, wasm.__wbindgen_malloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.chat_decrypt(this.__wbg_ptr, ptr0, len0, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    /**
     * Decrypt an encrypted conversation key (ECIES).
     * @param {string} encrypted_key_b64
     * @returns {Uint8Array}
     */
    decryptConversationKey(encrypted_key_b64) {
        const ptr0 = passStringToWasm0(encrypted_key_b64, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.chat_decryptConversationKey(this.__wbg_ptr, ptr0, len0);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v2;
    }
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
     * @param {any} params
     * @returns {any}
     */
    decryptEvent(params) {
        const ret = wasm.chat_decryptEvent(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {any}
     */
    decryptEvents(params) {
        const ret = wasm.chat_decryptEvents(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {Uint8Array}
     */
    decryptFile(params) {
        const ret = wasm.chat_decryptFile(this.__wbg_ptr, params);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * Decrypt a file encrypted under a key you already hold, as downloaded,
     * such as a group's avatar image under the conversation key for the
     * version its avatar change names.
     *
     * Takes a single params object: `encrypted` (Uint8Array) and `key`, the
     * raw 32-byte key the file was encrypted under (Uint8Array). A key that
     * is not 32 bytes fails with kind `invalidInput`, and bytes that are not
     * the complete file encrypted under the key with kind `decryption`.
     * @param {any} params
     * @returns {Uint8Array}
     */
    decryptFileWithKey(params) {
        const ret = wasm.chat_decryptFileWithKey(this.__wbg_ptr, params);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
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
     * @param {any} params
     * @returns {any}
     */
    encryptAddReaction(params) {
        const ret = wasm.chat_encryptAddReaction(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {any}
     */
    encryptEdit(params) {
        const ret = wasm.chat_encryptEdit(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {Uint8Array}
     */
    encryptFile(params) {
        const ret = wasm.chat_encryptFile(this.__wbg_ptr, params);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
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
     * @param {any} params
     * @returns {Uint8Array}
     */
    encryptFileWithKey(params) {
        const ret = wasm.chat_encryptFileWithKey(this.__wbg_ptr, params);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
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
     * @param {any} params
     * @returns {any}
     */
    encryptForward(params) {
        const ret = wasm.chat_encryptForward(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {any}
     */
    encryptMessage(params) {
        const ret = wasm.chat_encryptMessage(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Encrypt a reaction-remove.
     *
     * Takes the same params object shape as `encryptAddReaction`.
     * @param {any} params
     * @returns {any}
     */
    encryptRemoveReaction(params) {
        const ret = wasm.chat_encryptRemoveReaction(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {any}
     */
    encryptReply(params) {
        const ret = wasm.chat_encryptReply(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Export private keys as raw bytes (`Uint8Array`).
     * @returns {Uint8Array}
     */
    exportKeys() {
        const ret = wasm.chat_exportKeys(this.__wbg_ptr);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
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
     * @param {string[]} events
     * @returns {any}
     */
    extractConversationKeys(events) {
        const ptr0 = passArrayJsValueToWasm0(events, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.chat_extractConversationKeys(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Create an incremental decryptor for an encrypted file too large to
     * hold in memory. Takes the params of `decryptFile` apart from
     * `encrypted`, which is fed to the decryptor, and reads the key cache
     * as `decryptFile` does when `conversationKeys` is omitted.
     * @param {any} params
     * @returns {FileDecryptor}
     */
    fileDecryptor(params) {
        const ret = wasm.chat_fileDecryptor(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return FileDecryptor.__wrap(ret[0]);
    }
    /**
     * Create an incremental encryptor for a file too large to hold in
     * memory. Takes the params of `encryptFile` apart from `file`, which is
     * fed to the encryptor.
     * @param {any} params
     * @returns {FileEncryptor}
     */
    fileEncryptor(params) {
        const ret = wasm.chat_fileEncryptor(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return FileEncryptor.__wrap(ret[0]);
    }
    /**
     * Generate new keypairs and return the registration payload.
     * @returns {any}
     */
    generateKeypairs() {
        const ret = wasm.chat_generateKeypairs(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Get the fingerprint of the loaded identity public key.
     *
     * Returns a URL-safe base64 string that users can compare
     * out-of-band (e.g. in person or over a trusted channel) to
     * verify key authenticity.
     * @returns {string}
     */
    getPublicKeyFingerprint() {
        let deferred2_0;
        let deferred2_1;
        try {
            const ret = wasm.chat_getPublicKeyFingerprint(this.__wbg_ptr);
            var ptr1 = ret[0];
            var len1 = ret[1];
            if (ret[3]) {
                ptr1 = 0; len1 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred2_0 = ptr1;
            deferred2_1 = len1;
            return getStringFromWasm0(ptr1, len1);
        } finally {
            wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
        }
    }
    /**
     * Get current public keys.
     * @returns {any}
     */
    getPublicKeys() {
        const ret = wasm.chat_getPublicKeys(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Returns `true` when the identity key is loaded (sufficient for decryption).
     * @returns {boolean}
     */
    hasIdentityKey() {
        const ret = wasm.chat_hasIdentityKey(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Import private keys: `{ keys, signingKeyVersion? }`, where `keys` is
     * the `Uint8Array` `exportKeys` returned. The SDK's copy of the bytes is
     * zeroized after import. When `signingKeyVersion` is given it also
     * records the public key version the keys were registered under
     * (participant-key filtering plus the session `signingKeyVersion`).
     * @param {any} params
     */
    importKeys(params) {
        const ret = wasm.chat_importKeys(this.__wbg_ptr, params);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Returns `true` when both identity and signing keys are loaded.
     * @returns {boolean}
     */
    isUnlocked() {
        const ret = wasm.chat_isUnlocked(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Clear keys from memory.
     */
    lock() {
        wasm.chat_lock(this.__wbg_ptr);
    }
    /**
     * Report whether the loaded identity public key is the key in
     * `publicKeyB64`.
     *
     * The X API returns the identity public key in SPKI/DER encoding while
     * `getPublicKeys` returns the raw SEC1 point; this accepts either
     * encoding, so use it to check whether the keys on this device belong
     * to a key registered to the account.
     * @param {string} public_key_b64
     * @returns {boolean}
     */
    matchesRegisteredKey(public_key_b64) {
        const ptr0 = passStringToWasm0(public_key_b64, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.chat_matchesRegisteredKey(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * @param {any} events
     * @returns {any}
     */
    missingConversationKeysInEvents(events) {
        const ret = wasm.chat_missingConversationKeysInEvents(this.__wbg_ptr, events);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * The users whose public keys a `decryptEvents` result was missing:
     * the sender of each event in the result's `missingSigningKeys`, once
     * each, in batch order. Fetch their keys, add them with
     * `addPublicKeys`, and decrypt the batch again.
     *
     * A key this call returned a user for is not asked for again for a
     * minute unless it arrives, so a lookup that did not bring the key is
     * not repeated with every batch.
     * @param {any} result
     * @returns {string[]}
     */
    missingPublicKeys(result) {
        const ret = wasm.chat_missingPublicKeys(this.__wbg_ptr, result);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * The users whose public keys a prepare call that makes a conversation
     * key would be missing: the members it encrypts the key to who have no
     * stored key with a valid identity binding. `call` names the prepare
     * call (`conversationKeyChange`, `groupCreate`, `groupMembersChange` or
     * `groupMembersRemove`) and `params` is the params object that call
     * takes. Empty when the params pass `publicKeys`. A user this call
     * returned is not returned again for a minute while the store still
     * has no key for that user. The JS wrapper calls this before it asks
     * its public-key hook. Not API.
     * @param {string} call
     * @param {any} params
     * @returns {string[]}
     */
    missingPublicKeysFor(call, params) {
        const ptr0 = passStringToWasm0(call, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.chat_missingPublicKeysFor(this.__wbg_ptr, ptr0, len0, params);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v2 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v2;
    }
    /**
     * @param {any} records
     * @returns {any}
     */
    missingPublicKeysForConversationKeyRecords(records) {
        const ret = wasm.chat_missingPublicKeysForConversationKeyRecords(this.__wbg_ptr, records);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @param {string} conversation_id
     * @param {string | null} [sender_id]
     * @returns {string | undefined}
     */
    needsConversationKey(conversation_id, sender_id) {
        const ptr0 = passStringToWasm0(conversation_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(sender_id) ? 0 : passStringToWasm0(sender_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        const ret = wasm.chat_needsConversationKey(this.__wbg_ptr, ptr0, len0, ptr1, len1);
        let v3;
        if (ret[0] !== 0) {
            v3 = getStringFromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        }
        return v3;
    }
    /**
     * @param {string} event_b64
     * @returns {string | undefined}
     */
    needsConversationKeyForEvent(event_b64) {
        const ptr0 = passStringToWasm0(event_b64, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.chat_needsConversationKeyForEvent(this.__wbg_ptr, ptr0, len0);
        let v2;
        if (ret[0] !== 0) {
            v2 = getStringFromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        }
        return v2;
    }
    /**
     * Create a new Chat instance.
     */
    constructor() {
        const ret = wasm.chat_new();
        this.__wbg_ptr = ret >>> 0;
        ChatFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Sign archiving or unarchiving a conversation, group or one-to-one.
     *
     * Takes a single params object with camelCase keys: `conversationId`,
     * `archived` (`true` signs an archive, `false` an unarchive), plus
     * optional `senderId` / `signingKeyVersion` (resolved from the session
     * identity when omitted). Returns the request's `actionSignatures`,
     * shaped as `prepareMessageDelete` returns them.
     * @param {any} params
     * @returns {any}
     */
    prepareConversationArchive(params) {
        const ret = wasm.chat_prepareConversationArchive(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign deleting a conversation, group or one-to-one, for the signer alone.
     *
     * Takes a single params object with camelCase keys: `conversationId`, plus
     * optional `senderId` / `signingKeyVersion` (resolved from the session
     * identity when omitted). Returns the request's `actionSignatures`,
     * shaped as `prepareMessageDelete` returns them.
     * @param {any} params
     * @returns {any}
     */
    prepareConversationDelete(params) {
        const ret = wasm.chat_prepareConversationDelete(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {any}
     */
    prepareConversationKeyChange(params) {
        const ret = wasm.chat_prepareConversationKeyChange(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign muting or unmuting a conversation, group or one-to-one, for the
     * signer alone.
     *
     * Takes a single params object with camelCase keys: `conversationId`,
     * `muted` (`true` signs a mute, `false` an unmute), plus optional
     * `senderId` / `signingKeyVersion` (resolved from the session identity
     * when omitted). Returns the request's `actionSignatures`, shaped as
     * `prepareMessageDelete` returns them.
     * @param {any} params
     * @returns {any}
     */
    prepareConversationMute(params) {
        const ret = wasm.chat_prepareConversationMute(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign adding group admins.
     * @param {any} params
     * @returns {any}
     */
    prepareGroupAdminsAdd(params) {
        const ret = wasm.chat_prepareGroupAdminsAdd(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign removing group admins.
     * @param {any} params
     * @returns {any}
     */
    prepareGroupAdminsRemove(params) {
        const ret = wasm.chat_prepareGroupAdminsRemove(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign a group avatar change: `newAvatarUrl`, the avatar image's media
     * URL, as is, and `conversationKeyVersion`, the version of the key the
     * image is encrypted under. With `conversationKeyVersion` omitted,
     * `null` or empty, the change signs the version of the conversation's
     * newest key in the opt-in key cache, and throws an invalid-state error
     * when no key is cached. Returns `{ actionSignatures }`.
     * @param {any} params
     * @returns {any}
     */
    prepareGroupAvatarChange(params) {
        const ret = wasm.chat_prepareGroupAvatarChange(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {any}
     */
    prepareGroupCreate(params) {
        const ret = wasm.chat_prepareGroupCreate(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Encrypt a new group description under the conversation key and sign
     * the change; shaped as `prepareGroupTitleChange`.
     * @param {any} params
     * @returns {any}
     */
    prepareGroupDescriptionChange(params) {
        const ret = wasm.chat_prepareGroupDescriptionChange(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign disabling a group invite. `disabledBy` defaults to the sender.
     * @param {any} params
     * @returns {any}
     */
    prepareGroupInviteDisable(params) {
        const ret = wasm.chat_prepareGroupInviteDisable(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign enabling a group invite. An omitted expiry or affiliate signs `null`.
     * @param {any} params
     * @returns {any}
     */
    prepareGroupInviteEnable(params) {
        const ret = wasm.chat_prepareGroupInviteEnable(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign rejecting group join requests.
     * @param {any} params
     * @returns {any}
     */
    prepareGroupJoinReject(params) {
        const ret = wasm.chat_prepareGroupJoinReject(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign a request to join a group. `requestingUserId` defaults to the sender.
     * @param {any} params
     * @returns {any}
     */
    prepareGroupJoinRequest(params) {
        const ret = wasm.chat_prepareGroupJoinRequest(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign leaving a group: a removal of the sender, an admin add when
     * `promoteAdminId` is set, and a conversation delete. Does not rotate
     * the key.
     * @param {any} params
     * @returns {any}
     */
    prepareGroupLeave(params) {
        const ret = wasm.chat_prepareGroupLeave(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {any}
     */
    prepareGroupMembersChange(params) {
        const ret = wasm.chat_prepareGroupMembersChange(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {any}
     */
    prepareGroupMembersRemove(params) {
        const ret = wasm.chat_prepareGroupMembersRemove(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Encrypt a new group title under the conversation key and sign the
     * change. `newTitle` is plaintext; `conversationKey` /
     * `conversationKeyVersion` resolve from the key cache when omitted.
     * Returns `{ encryptedValue, conversationKeyVersion, actionSignatures }`.
     * @param {any} params
     * @returns {any}
     */
    prepareGroupTitleChange(params) {
        const ret = wasm.chat_prepareGroupTitleChange(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {any}
     */
    prepareMarkConversationRead(params) {
        const ret = wasm.chat_prepareMarkConversationRead(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {any} params
     * @returns {any}
     */
    prepareMessageDelete(params) {
        const ret = wasm.chat_prepareMessageDelete(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign a message-TTL change. The signature covers `ttlMsec` only.
     * @param {any} params
     * @returns {any}
     */
    prepareMessageTtlChange(params) {
        const ret = wasm.chat_prepareMessageTtlChange(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign clearing a conversation's message TTL.
     * @param {any} params
     * @returns {any}
     */
    prepareMessageTtlRemove(params) {
        const ret = wasm.chat_prepareMessageTtlRemove(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Sign one screen-capture setting. `change` is `blockingEnabled`,
     * `blockingDisabled`, `detectionEnabled`, or `detectionDisabled`.
     * @param {any} params
     * @returns {any}
     */
    prepareScreenCapture(params) {
        const ret = wasm.chat_prepareScreenCapture(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Recover from a send problem (`conversationKeyOutOfDate` or
     * `recipientKeyChanged`).
     * @param {any} params
     * @returns {any}
     */
    recoverSend(params) {
        const ret = wasm.chat_recoverSend(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @param {any} params
     * @returns {any}
     */
    sendRecoveryFetchPlan(params) {
        const ret = wasm.chat_sendRecoveryFetchPlan(this.__wbg_ptr, params);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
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
     * @param {boolean} enabled
     */
    setCacheKeys(enabled) {
        wasm.chat_setCacheKeys(this.__wbg_ptr, enabled);
    }
    /**
     * Set the session identity: `{ userId, signingKeyVersion, clientAppId? }`.
     * Passing `clientAppId` turns on connected-app mode for non-self 1:1 and group sends, actions, and key changes.
     * @param {any} params
     */
    setIdentity(params) {
        const ret = wasm.chat_setIdentity(this.__wbg_ptr, params);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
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
     * @param {boolean} reject
     */
    setRejectUnverified(reject) {
        wasm.chat_setRejectUnverified(this.__wbg_ptr, reject);
    }
    /**
     * Store signing keys to use when a decrypt call omits its `signingKeys`
     * argument (same array shape as `decryptEvents`). Only this call,
     * `addSigningKeys` and `addPublicKeys` populate the store — a key
     * carried inside an event is never trusted for verification. Each call
     * replaces the previous set; `addSigningKeys` and `addPublicKeys` keep
     * it.
     * @param {any} signing_keys
     */
    setSigningKeys(signing_keys) {
        const ret = wasm.chat_setSigningKeys(this.__wbg_ptr, signing_keys);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Sign data. Returns raw signature bytes (`Uint8Array`).
     * @param {Uint8Array} data
     * @returns {Uint8Array}
     */
    sign(data) {
        const ptr0 = passArray8ToWasm0(data, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.chat_sign(this.__wbg_ptr, ptr0, len0);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v2;
    }
    /**
     * Verify a signature.
     * @param {string} public_key_b64
     * @param {Uint8Array} signature
     * @param {Uint8Array} data
     * @returns {boolean}
     */
    verify(public_key_b64, signature, data) {
        const ptr0 = passStringToWasm0(public_key_b64, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(signature, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray8ToWasm0(data, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.chat_verify(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Verify that a signing key is authentically bound to an identity key.
     *
     * Call this when you receive another user's public keys from the X API
     * to detect server-side key substitution. All inputs are base64.
     * @param {string} identity_public_key_b64
     * @param {string} signing_public_key_b64
     * @param {string} identity_public_key_signature_b64
     * @returns {boolean}
     */
    verifyKeyBinding(identity_public_key_b64, signing_public_key_b64, identity_public_key_signature_b64) {
        const ptr0 = passStringToWasm0(identity_public_key_b64, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(signing_public_key_b64, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(identity_public_key_signature_b64, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.chat_verifyKeyBinding(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
}
if (Symbol.dispose) Chat.prototype[Symbol.dispose] = Chat.prototype.free;

/**
 * Incremental decryptor for one encrypted file.
 *
 * Feed the encrypted bytes with `push`; call `finish` once at end of input.
 * `finish` throws if the file ended before its final frame (truncation), so
 * callers must not treat the bytes as complete until `finish` succeeds.
 */
export class FileDecryptor {
    static __wrap(ptr) {
        ptr = ptr >>> 0;
        const obj = Object.create(FileDecryptor.prototype);
        obj.__wbg_ptr = ptr;
        FileDecryptorFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        FileDecryptorFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_filedecryptor_free(ptr, 0);
    }
    /**
     * Decrypt the final frame and consume the decryptor.
     * @returns {Uint8Array}
     */
    finish() {
        const ptr = this.__destroy_into_raw();
        const ret = wasm.filedecryptor_finish(ptr);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * Decrypt a chunk of the encrypted file, returning the bytes available
     * so far.
     * @param {Uint8Array} ciphertext
     * @returns {Uint8Array}
     */
    push(ciphertext) {
        const ptr0 = passArray8ToWasm0(ciphertext, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.filedecryptor_push(this.__wbg_ptr, ptr0, len0);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v2;
    }
}
if (Symbol.dispose) FileDecryptor.prototype[Symbol.dispose] = FileDecryptor.prototype.free;

/**
 * Incremental encryptor for one file of an outgoing message.
 *
 * Feed the file with `push`; call `finish` once to emit the final frame.
 */
export class FileEncryptor {
    static __wrap(ptr) {
        ptr = ptr >>> 0;
        const obj = Object.create(FileEncryptor.prototype);
        obj.__wbg_ptr = ptr;
        FileEncryptorFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        FileEncryptorFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_fileencryptor_free(ptr, 0);
    }
    /**
     * Emit the final frame and consume the encryptor.
     * @returns {Uint8Array}
     */
    finish() {
        const ptr = this.__destroy_into_raw();
        const ret = wasm.fileencryptor_finish(ptr);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * Encrypt a chunk of the file, returning the encrypted bytes available
     * so far.
     * @param {Uint8Array} plaintext
     * @returns {Uint8Array}
     */
    push(plaintext) {
        const ptr0 = passArray8ToWasm0(plaintext, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.fileencryptor_push(this.__wbg_ptr, ptr0, len0);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v2;
    }
}
if (Symbol.dispose) FileEncryptor.prototype[Symbol.dispose] = FileEncryptor.prototype.free;

/**
 * Report the result of the GET `id`: its HTTP status, 0 when no complete
 * response arrived, and its body. Returns the next GET to perform, a
 * refresh or a retry, in the shape `__featureStart` returns, or
 * `undefined`.
 * @param {number} id
 * @param {number} status
 * @param {Uint8Array} body
 * @returns {any}
 */
export function __featureComplete(id, status, body) {
    const ptr0 = passArray8ToWasm0(body, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.__featureComplete(id, status, ptr0, len0);
    return ret;
}

/**
 * Hand over the value of the `CHAT_XDK_API_BASE_URL` environment variable,
 * absent when it is unset: WebAssembly has no environment to read it from.
 * @param {string | null} [base]
 */
export function __featureSetApiBaseUrl(base) {
    var ptr0 = isLikeNone(base) ? 0 : passStringToWasm0(base, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    var len0 = WASM_VECTOR_LEN;
    wasm.__featureSetApiBaseUrl(ptr0, len0);
}

/**
 * For this repository's tests: the endpoint of every chat that does not set
 * its own, or the one the environment asks for when absent.
 * @param {string | null} [endpoint]
 */
export function __featureSetDefaultEndpoint(endpoint) {
    var ptr0 = isLikeNone(endpoint) ? 0 : passStringToWasm0(endpoint, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    var len0 = WASM_VECTOR_LEN;
    wasm.__featureSetDefaultEndpoint(ptr0, len0);
}

/**
 * The Juicebox client config and PIN guess budget of an X API Juicebox
 * config: `{ sdkConfig, maxGuessCount }`.
 * @param {string} config_json
 * @returns {any}
 */
export function __juiceboxClientConfig(config_json) {
    const ptr0 = passStringToWasm0(config_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.__juiceboxClientConfig(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * The error a Juicebox `operation` (`register`, `recover` or `delete`)
 * that failed for `reason` throws.
 * @param {string} operation
 * @param {string} reason
 * @param {number | null} [guesses_remaining]
 * @returns {any}
 */
export function __juiceboxError(operation, reason, guesses_remaining) {
    const ptr0 = passStringToWasm0(operation, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(reason, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.__juiceboxError(ptr0, len0, ptr1, len1, isLikeNone(guesses_remaining) ? 0xFFFFFF : guesses_remaining);
    return ret;
}

/**
 * The error a Juicebox call throws on a chat without a Juicebox config.
 * @returns {any}
 */
export function __noJuiceboxConfig() {
    const ret = wasm.__noJuiceboxConfig();
    return ret;
}

/**
 * Register the class of the errors this module throws. Not API.
 * @param {Function} _class
 */
export function __setErrorClass(_class) {
    wasm.__setErrorClass(_class);
}

/**
 * Check a new PIN under the rule `setup` and `changePin` apply.
 * @param {Uint8Array} pin
 */
export function __validateNewPin(pin) {
    const ptr0 = passArray8ToWasm0(pin, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.__validateNewPin(ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Decode base64 string to bytes.
 *
 * Returns null if the input is not valid base64.
 * @param {string} b64
 * @returns {Uint8Array | undefined}
 */
export function base64ToBytes(b64) {
    const ptr0 = passStringToWasm0(b64, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.base64ToBytes(ptr0, len0);
    let v2;
    if (ret[0] !== 0) {
        v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    }
    return v2;
}

/**
 * Encode bytes to base64 string.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.bytesToBase64(ptr0, len0);
        deferred2_0 = ret[0];
        deferred2_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Encode bytes to lowercase hex string.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.bytesToHex(ptr0, len0);
        deferred2_0 = ret[0];
        deferred2_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Detect image dimensions from file bytes.
 *
 * Supports PNG, JPEG, GIF, WebP, and BMP.
 * Returns `{ width, height }` or null.
 * @param {Uint8Array} bytes
 * @returns {any}
 */
export function detectImageDimensions(bytes) {
    const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.detectImageDimensions(ptr0, len0);
    return ret;
}

/**
 * Detect MIME type from file bytes using magic numbers.
 *
 * Returns the MIME type string (e.g., "image/png", "video/mp4") or null.
 * @param {Uint8Array} bytes
 * @returns {string | undefined}
 */
export function detectMimeType(bytes) {
    const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.detectMimeType(ptr0, len0);
    let v2;
    if (ret[0] !== 0) {
        v2 = getStringFromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    }
    return v2;
}

/**
 * Return the exact size of a file once encrypted: the size its upload
 * declares before the file is encrypted.
 * @param {number} plaintext_size
 * @returns {number}
 */
export function encryptedFileSize(plaintext_size) {
    const ret = wasm.encryptedFileSize(plaintext_size);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}

/**
 * Decode hex string to bytes.
 *
 * Returns null if the input is not valid hex.
 * @param {string} hex
 * @returns {Uint8Array | undefined}
 */
export function hexToBytes(hex) {
    const ptr0 = passStringToWasm0(hex, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.hexToBytes(ptr0, len0);
    let v2;
    if (ret[0] !== 0) {
        v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    }
    return v2;
}

/**
 * Initialize panic hook for better error messages in console.
 */
export function init() {
    wasm.init();
}

function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg_Error_83742b46f01ce22d: function(arg0, arg1) {
            const ret = Error(getStringFromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_Number_a5a435bd7bbec835: function(arg0) {
            const ret = Number(arg0);
            return ret;
        },
        __wbg_String_8564e559799eccda: function(arg0, arg1) {
            const ret = String(arg1);
            const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_bigint_get_as_i64_447a76b5c6ef7bda: function(arg0, arg1) {
            const v = arg1;
            const ret = typeof(v) === 'bigint' ? v : undefined;
            getDataViewMemory0().setBigInt64(arg0 + 8 * 1, isLikeNone(ret) ? BigInt(0) : ret, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
        },
        __wbg___wbindgen_boolean_get_c0f3f60bac5a78d1: function(arg0) {
            const v = arg0;
            const ret = typeof(v) === 'boolean' ? v : undefined;
            return isLikeNone(ret) ? 0xFFFFFF : ret ? 1 : 0;
        },
        __wbg___wbindgen_debug_string_5398f5bb970e0daa: function(arg0, arg1) {
            const ret = debugString(arg1);
            const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_in_41dbb8413020e076: function(arg0, arg1) {
            const ret = arg0 in arg1;
            return ret;
        },
        __wbg___wbindgen_is_bigint_e2141d4f045b7eda: function(arg0) {
            const ret = typeof(arg0) === 'bigint';
            return ret;
        },
        __wbg___wbindgen_is_function_3c846841762788c1: function(arg0) {
            const ret = typeof(arg0) === 'function';
            return ret;
        },
        __wbg___wbindgen_is_null_0b605fc6b167c56f: function(arg0) {
            const ret = arg0 === null;
            return ret;
        },
        __wbg___wbindgen_is_object_781bc9f159099513: function(arg0) {
            const val = arg0;
            const ret = typeof(val) === 'object' && val !== null;
            return ret;
        },
        __wbg___wbindgen_is_string_7ef6b97b02428fae: function(arg0) {
            const ret = typeof(arg0) === 'string';
            return ret;
        },
        __wbg___wbindgen_is_undefined_52709e72fb9f179c: function(arg0) {
            const ret = arg0 === undefined;
            return ret;
        },
        __wbg___wbindgen_jsval_eq_ee31bfad3e536463: function(arg0, arg1) {
            const ret = arg0 === arg1;
            return ret;
        },
        __wbg___wbindgen_jsval_loose_eq_5bcc3bed3c69e72b: function(arg0, arg1) {
            const ret = arg0 == arg1;
            return ret;
        },
        __wbg___wbindgen_number_get_34bb9d9dcfa21373: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'number' ? obj : undefined;
            getDataViewMemory0().setFloat64(arg0 + 8 * 1, isLikeNone(ret) ? 0 : ret, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
        },
        __wbg___wbindgen_string_get_395e606bd0ee4427: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'string' ? obj : undefined;
            var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_throw_6ddd609b62940d55: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_call_2d781c1f4d5c0ef8: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = arg0.call(arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_call_e133b57c9155d22c: function() { return handleError(function (arg0, arg1) {
            const ret = arg0.call(arg1);
            return ret;
        }, arguments); },
        __wbg_construct_526a6dedb187eba9: function() { return handleError(function (arg0, arg1) {
            const ret = Reflect.construct(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_crypto_38df2bab126b63dc: function(arg0) {
            const ret = arg0.crypto;
            return ret;
        },
        __wbg_done_08ce71ee07e3bd17: function(arg0) {
            const ret = arg0.done;
            return ret;
        },
        __wbg_entries_e8a20ff8c9757101: function(arg0) {
            const ret = Object.entries(arg0);
            return ret;
        },
        __wbg_error_a6fa202b58aa1cd3: function(arg0, arg1) {
            let deferred0_0;
            let deferred0_1;
            try {
                deferred0_0 = arg0;
                deferred0_1 = arg1;
                console.error(getStringFromWasm0(arg0, arg1));
            } finally {
                wasm.__wbindgen_free(deferred0_0, deferred0_1, 1);
            }
        },
        __wbg_from_4bdf88943703fd48: function(arg0) {
            const ret = Array.from(arg0);
            return ret;
        },
        __wbg_getRandomValues_c44a50d8cfdaebeb: function() { return handleError(function (arg0, arg1) {
            arg0.getRandomValues(arg1);
        }, arguments); },
        __wbg_get_326e41e095fb2575: function() { return handleError(function (arg0, arg1) {
            const ret = Reflect.get(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_get_3ef1eba1850ade27: function() { return handleError(function (arg0, arg1) {
            const ret = Reflect.get(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_get_a8ee5c45dabc1b3b: function(arg0, arg1) {
            const ret = arg0[arg1 >>> 0];
            return ret;
        },
        __wbg_get_unchecked_329cfe50afab7352: function(arg0, arg1) {
            const ret = arg0[arg1 >>> 0];
            return ret;
        },
        __wbg_get_with_ref_key_6412cf3094599694: function(arg0, arg1) {
            const ret = arg0[arg1];
            return ret;
        },
        __wbg_instanceof_ArrayBuffer_101e2bf31071a9f6: function(arg0) {
            let result;
            try {
                result = arg0 instanceof ArrayBuffer;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instanceof_Map_f194b366846aca0c: function(arg0) {
            let result;
            try {
                result = arg0 instanceof Map;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instanceof_Uint8Array_740438561a5b956d: function(arg0) {
            let result;
            try {
                result = arg0 instanceof Uint8Array;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_isArray_33b91feb269ff46e: function(arg0) {
            const ret = Array.isArray(arg0);
            return ret;
        },
        __wbg_isSafeInteger_ecd6a7f9c3e053cd: function(arg0) {
            const ret = Number.isSafeInteger(arg0);
            return ret;
        },
        __wbg_iterator_d8f549ec8fb061b1: function() {
            const ret = Symbol.iterator;
            return ret;
        },
        __wbg_length_b3416cf66a5452c8: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_length_ea16607d7b61445b: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_msCrypto_bd5a034af96bcba6: function(arg0) {
            const ret = arg0.msCrypto;
            return ret;
        },
        __wbg_new_227d7c05414eb861: function() {
            const ret = new Error();
            return ret;
        },
        __wbg_new_49d5571bd3f0c4d4: function() {
            const ret = new Map();
            return ret;
        },
        __wbg_new_5f486cdf45a04d78: function(arg0) {
            const ret = new Uint8Array(arg0);
            return ret;
        },
        __wbg_new_a70fbab9066b301f: function() {
            const ret = new Array();
            return ret;
        },
        __wbg_new_ab79df5bd7c26067: function() {
            const ret = new Object();
            return ret;
        },
        __wbg_new_d15cb560a6a0e5f0: function(arg0, arg1) {
            const ret = new Error(getStringFromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_new_from_slice_22da9388ac046e50: function(arg0, arg1) {
            const ret = new Uint8Array(getArrayU8FromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_new_with_length_825018a1616e9e55: function(arg0) {
            const ret = new Uint8Array(arg0 >>> 0);
            return ret;
        },
        __wbg_next_11b99ee6237339e3: function() { return handleError(function (arg0) {
            const ret = arg0.next();
            return ret;
        }, arguments); },
        __wbg_next_e01a967809d1aa68: function(arg0) {
            const ret = arg0.next;
            return ret;
        },
        __wbg_node_84ea875411254db1: function(arg0) {
            const ret = arg0.node;
            return ret;
        },
        __wbg_now_16f0c993d5dd6c27: function() {
            const ret = Date.now();
            return ret;
        },
        __wbg_of_8fd5dd402bc67165: function(arg0, arg1, arg2) {
            const ret = Array.of(arg0, arg1, arg2);
            return ret;
        },
        __wbg_process_44c7a14e11e9f69e: function(arg0) {
            const ret = arg0.process;
            return ret;
        },
        __wbg_prototypesetcall_d62e5099504357e6: function(arg0, arg1, arg2) {
            Uint8Array.prototype.set.call(getArrayU8FromWasm0(arg0, arg1), arg2);
        },
        __wbg_push_e87b0e732085a946: function(arg0, arg1) {
            const ret = arg0.push(arg1);
            return ret;
        },
        __wbg_randomFillSync_6c25eac9869eb53c: function() { return handleError(function (arg0, arg1) {
            arg0.randomFillSync(arg1);
        }, arguments); },
        __wbg_require_b4edbdcf3e2a1ef0: function() { return handleError(function () {
            const ret = module.require;
            return ret;
        }, arguments); },
        __wbg_set_282384002438957f: function(arg0, arg1, arg2) {
            arg0[arg1 >>> 0] = arg2;
        },
        __wbg_set_6be42768c690e380: function(arg0, arg1, arg2) {
            arg0[arg1] = arg2;
        },
        __wbg_set_7eaa4f96924fd6b3: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = Reflect.set(arg0, arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_set_bf7251625df30a02: function(arg0, arg1, arg2) {
            const ret = arg0.set(arg1, arg2);
            return ret;
        },
        __wbg_set_name_7ef37fe858379aaf: function(arg0, arg1, arg2) {
            arg0.name = getStringFromWasm0(arg1, arg2);
        },
        __wbg_stack_3b0d974bbf31e44f: function(arg0, arg1) {
            const ret = arg1.stack;
            const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg_static_accessor_GLOBAL_8adb955bd33fac2f: function() {
            const ret = typeof global === 'undefined' ? null : global;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_GLOBAL_THIS_ad356e0db91c7913: function() {
            const ret = typeof globalThis === 'undefined' ? null : globalThis;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_SELF_f207c857566db248: function() {
            const ret = typeof self === 'undefined' ? null : self;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_WINDOW_bb9f1ba69d61b386: function() {
            const ret = typeof window === 'undefined' ? null : window;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_subarray_a068d24e39478a8a: function(arg0, arg1, arg2) {
            const ret = arg0.subarray(arg1 >>> 0, arg2 >>> 0);
            return ret;
        },
        __wbg_value_21fc78aab0322612: function(arg0) {
            const ret = arg0.value;
            return ret;
        },
        __wbg_versions_276b2795b1c6a219: function(arg0) {
            const ret = arg0.versions;
            return ret;
        },
        __wbindgen_cast_0000000000000001: function(arg0) {
            // Cast intrinsic for `F64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_cast_0000000000000002: function(arg0) {
            // Cast intrinsic for `I64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_cast_0000000000000003: function(arg0, arg1) {
            // Cast intrinsic for `Ref(Slice(U8)) -> NamedExternref("Uint8Array")`.
            const ret = getArrayU8FromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_cast_0000000000000004: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_cast_0000000000000005: function(arg0) {
            // Cast intrinsic for `U64 -> Externref`.
            const ret = BigInt.asUintN(64, arg0);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    return {
        __proto__: null,
        "./chat_xdk_wasm_bg.js": import0,
    };
}

const ChatFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_chat_free(ptr >>> 0, 1));
const FileDecryptorFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_filedecryptor_free(ptr >>> 0, 1));
const FileEncryptorFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_fileencryptor_free(ptr >>> 0, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function debugString(val) {
    // primitive types
    const type = typeof val;
    if (type == 'number' || type == 'boolean' || val == null) {
        return  `${val}`;
    }
    if (type == 'string') {
        return `"${val}"`;
    }
    if (type == 'symbol') {
        const description = val.description;
        if (description == null) {
            return 'Symbol';
        } else {
            return `Symbol(${description})`;
        }
    }
    if (type == 'function') {
        const name = val.name;
        if (typeof name == 'string' && name.length > 0) {
            return `Function(${name})`;
        } else {
            return 'Function';
        }
    }
    // objects
    if (Array.isArray(val)) {
        const length = val.length;
        let debug = '[';
        if (length > 0) {
            debug += debugString(val[0]);
        }
        for(let i = 1; i < length; i++) {
            debug += ', ' + debugString(val[i]);
        }
        debug += ']';
        return debug;
    }
    // Test for built-in
    const builtInMatches = /\[object ([^\]]+)\]/.exec(toString.call(val));
    let className;
    if (builtInMatches && builtInMatches.length > 1) {
        className = builtInMatches[1];
    } else {
        // Failed to match the standard '[object ClassName]'
        return toString.call(val);
    }
    if (className == 'Object') {
        // we're a user defined class or Object
        // JSON.stringify avoids problems with cycles, and is generally much
        // easier than looping through ownProperties of `val`.
        try {
            return 'Object(' + JSON.stringify(val) + ')';
        } catch (_) {
            return 'Object';
        }
    }
    // errors
    if (val instanceof Error) {
        return `${val.name}: ${val.message}\n${val.stack}`;
    }
    // TODO we could test for more things here, like `Set`s and `Map`s.
    return className;
}

function getArrayJsValueFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    const mem = getDataViewMemory0();
    const result = [];
    for (let i = ptr; i < ptr + 4 * len; i += 4) {
        result.push(wasm.__wbindgen_externrefs.get(mem.getUint32(i, true)));
    }
    wasm.__externref_drop_slice(ptr, len);
    return result;
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(ptr, len);
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayJsValueToWasm0(array, malloc) {
    const ptr = malloc(array.length * 4, 4) >>> 0;
    for (let i = 0; i < array.length; i++) {
        const add = addToExternrefTable0(array[i]);
        getDataViewMemory0().setUint32(ptr + 4 * i, add, true);
    }
    WASM_VECTOR_LEN = array.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasm;
function __wbg_finalize_init(instance, module) {
    wasm = instance.exports;
    wasmModule = module;
    cachedDataViewMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = module.ok && expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('chat_xdk_wasm_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
