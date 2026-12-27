/*
 * roster_lock.h - the C interface to the Roster Lock room client
 * (librosterlock, built from native/rust/c).
 *
 * Conventions
 * - Anything structured crosses as UTF-8 JSON text: locks, selections,
 *   events, results. The shapes are the room protocol's
 *   (docs/v2/room-protocol-v1.md) and the TS types'.
 * - Functions returning rl_status give RL_OK or RL_ERROR; after RL_ERROR,
 *   rl_last_error() holds the message for this thread.
 * - Strings the library returns (char** out parameters) are the caller's
 *   and are released with rl_free. Strings passed in are only read during
 *   the call.
 * - Handles (rl_pieces, rl_room_client, rl_room, rl_job, rl_job_result) are
 *   released with their own _free function. Passing NULL to a _free is fine.
 * - Nothing calls back into the game except rl_job_run's progress callback,
 *   on the thread running the job.
 *
 * Two ways to run a room
 * 1. rl_room_client_*: the library joins the relay itself (WebSocket and
 *    worker threads); the game polls for events. Needs the relay-client
 *    and untrusted-script-lua features (on by default).
 * 2. rl_room_*: the game does the networking. It passes the relay's text
 *    frames in, sends the room's frames out, and runs the room's jobs
 *    (rl_job_run) on threads of its choosing.
 */
#ifndef ROSTER_LOCK_H
#define ROSTER_LOCK_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Bumped on any incompatible change to this header. Check it against
 * rl_abi_version() when loading the library dynamically. */
#define RL_ABI_VERSION 1

typedef int32_t rl_status;
#define RL_OK 0
#define RL_ERROR 1

uint32_t rl_abi_version(void);

/* This thread's last error message, or NULL. Owned by the library; valid
 * until the next failing call on this thread. */
const char *rl_last_error(void);

/* Frees a string the library returned. */
void rl_free(char *string);

/* ------------------------------------------------------------ machine keys
 *
 * A machine identifies itself to Roster Lock services - the relay's rooms, a
 * matchmaker, a game coordinator - by a machine key, signing each request.
 * These calls exist for those requests. They aren't a crypto library: a
 * game's own cryptography should use one. */

/* A new machine key from the OS random number generator: post-quantum,
 * Ed25519 + ML-DSA-44, written "ed25519-mldsa44:<hex>". Older plain Ed25519
 * keys (64 hex characters, no tag) keep working. Keep it to stay the same
 * machine. */
rl_status rl_generate_private_key(char **out_hex);

/* The public key of a machine key, in the same spelling (tagged for a
 * post-quantum key). */
rl_status rl_public_key(const char *private_key_hex, char **out_hex);

/* Signs a service request with the key's algorithm over the canonical JSON
 * of message_json (keys sorted, numbers as JavaScript prints them), as hex -
 * what the services verify. The message's fields are the service's (for
 * example {"service": "join-queue", "publicKey": ..., "timestamp": ...}). */
rl_status rl_sign_service_request(const char *private_key_hex,
                                  const char *message_json, char **out_hex);

/* ------------------------------------------------------------ pieces */

/* A pieces folder: <engine>/<pieceType>/<folder>/ per piece plus
 * rosterlock.sqlite3.db. Several running games may open the same folder;
 * a download one of them started is waited for, not repeated. Thread-safe,
 * and may be shared by several rooms. */
typedef struct rl_pieces rl_pieces;

/* options_json: {"piecesFolder": "/abs/path",
 *                "bundledFolders": ["/read/only/copy", ...],  (optional)
 *                "staleClaimSeconds": 30}                     (optional)
 * Bundled folders are copies of a pieces folder (e.g. shipped with the
 * game), used read-only. staleClaimSeconds: how long a crashed game's
 * unfinished download holds others up; every game sharing the folder
 * should use the same value. Other fields are ignored, so a room request
 * carrying these may be passed as is. */
rl_status rl_pieces_open(const char *options_json, rl_pieces **out);

/* Where a piece of the lock already is, without downloading it. On RL_OK,
 * *out_json is {"folder", "origin": "indexed"|"bundled", "pieceType",
 * "pieceId", "pieceVersions"}, or NULL if the piece isn't here. */
rl_status rl_pieces_locate(rl_pieces *pieces, const char *lock_json,
                           const char *piece_type, const char *piece_id,
                           char **out_json);

/* The files of a present piece that belong to one of its piece type's
 * assets (by the lock's asset globs), as a JSON array of paths relative to
 * the piece's folder. NULL in *out_json if the piece isn't here. Like the
 * match-agent's /v1/piece/asset-files. */
rl_status rl_pieces_asset_files(rl_pieces *pieces, const char *lock_json,
                                const char *piece_type, const char *piece_id,
                                const char *asset_name, char **out_json);

/* Rooms still using the pieces keep them alive until they end. */
void rl_pieces_free(rl_pieces *pieces);

/* ------------------------------------------------------------ room events
 *
 * Both ways of running a room report the same events, as JSON:
 *   {"type":"phase","phase":"user-selection"|"all-selection-for-user-decryption"|
 *                            "all-decryption-for-user-final"|"user-download"|
 *                            "all-download"|"ended"}
 *   {"type":"peer-download","update":{publicKey, type, pieceType, pieceVersions, ...}}
 *   {"type":"completed","finalSelection":{...},"downloadResults":{...}}
 *   {"type":"failed","reason":"..."}
 * The last event is always "completed" or "failed". downloadResults is
 * {pieceType: {pieceId: {pieceType, pieceId, pieceVersions, folder,
 * origin: "indexed"|"bundled"|"downloaded"}}}, folder an absolute path. */

/* ------------------------------------------------------------ 1. the library's room client */

typedef struct rl_room_client rl_room_client;

/* request_json: {"relayUrl": "https://relay.example", "roomId": "...",
 *                "privateKey": "<hex>",          this machine's key
 *                "playerSelections": {"0": {...}, "1": {...}},
 *                "lock": {...},                  the RosterLockV1Config
 *                "gameControlled": {...}}        (optional)
 * Returns at once; the room runs on a library thread. */
rl_status rl_room_client_start(const char *request_json, rl_pieces *pieces,
                               rl_room_client **out);

/* The next event, waiting up to timeout_ms (0: don't wait). False when
 * there's none yet, and after the last one. */
bool rl_room_client_next_event(rl_room_client *client, uint32_t timeout_ms,
                               char **out_json);

/* Stops the room if it's still running (it fails for every machine) and
 * frees the client. */
void rl_room_client_free(rl_room_client *client);

/* ------------------------------------------------------------ 2. the game's own networking */

/* The signed URLs for a room, as {"machinesUrl": "...", "websocketUrl": "..."}.
 * GET machinesUrl and give the body to rl_relay_parse_machines. Open a
 * WebSocket on websocketUrl with no extensions (no permessage-deflate).
 * The signature holds a timestamp, so make them just before use. */
rl_status rl_relay_urls(const char *relay_url, const char *room_id,
                        const char *private_key_hex, int64_t now_ms,
                        char **out_json);

/* The machines response as [{"publicKey": "...", "playerCount": n}, ...]. */
rl_status rl_relay_parse_machines(const char *body, char **out_json);

/* A room. Use it from one thread at a time. */
typedef struct rl_room rl_room;
/* Slow work the room hands out, and its result. */
typedef struct rl_job rl_job;
typedef struct rl_job_result rl_job_result;

/* setup_json: {"machines": [...from rl_relay_parse_machines...],
 *              "ownPublicKey": "<hex>",
 *              "playerSelections": {...}, "lock": {...},
 *              "gameControlled": {...}}   (optional)
 * now_ms: the game's clock in milliseconds; pass the same clock to every
 * call taking now_ms. */
rl_status rl_room_new(const char *setup_json, uint64_t now_ms, rl_room **out);

/* A text frame from the relay. RL_ERROR means the frame was unusable (for
 * example not JSON); the room's own failures arrive as events. */
rl_status rl_room_handle_frame(rl_room *room, const char *frame, uint64_t now_ms);

/* The WebSocket closed. reason may be NULL. */
void rl_room_socket_closed(rl_room *room, const char *reason);

/* Call every frame: timeouts and throttled download progress. */
void rl_room_tick(rl_room *room, uint64_t now_ms);

/* The next text frame to send to the relay, or false. */
bool rl_room_next_outgoing(rl_room *room, char **out_text);

/* The next event (see "room events"), or false. */
bool rl_room_next_event(rl_room *room, char **out_json);

/* The next job, or false. The caller owns it: rl_job_run it (on any
 * thread) or rl_job_free it. Keep handling frames and ticking while it
 * runs - the relay checks the machine is alive every few seconds. */
bool rl_room_next_job(rl_room *room, rl_job **out_job);

/* "run-selection" or "ensure-pieces". Owned by the library. */
const char *rl_job_kind(const rl_job *job);

/* Receives each download update from a running "ensure-pieces" job, on the
 * job's thread. Hand it to rl_room_report_download on the room's thread. */
typedef void (*rl_progress_fn)(void *user_data, const char *update_json);

/* Runs a job to the end on the calling thread (needs the
 * untrusted-script-lua feature, on by default). Takes ownership of job.
 * pieces is required for "ensure-pieces" jobs; progress may be NULL.
 * Failures travel in the result. Returns NULL only if job is NULL. */
rl_job_result *rl_job_run(rl_job *job, rl_pieces *pieces,
                          rl_progress_fn progress, void *user_data);

/* A download update a job's progress callback received. */
rl_status rl_room_report_download(rl_room *room, const char *update_json,
                                  uint64_t now_ms);

/* Hands a job's result back to the room it came from. Takes ownership of
 * result. A result for a room that has already ended is ignored. */
rl_status rl_room_complete_job(rl_room *room, rl_job_result *result,
                               uint64_t now_ms);

void rl_room_free(rl_room *room);
void rl_job_free(rl_job *job);
void rl_job_result_free(rl_job_result *result);

#ifdef __cplusplus
}
#endif

#endif /* ROSTER_LOCK_H */
