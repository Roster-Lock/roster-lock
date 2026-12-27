/* Checks the C interface from C: errors, ownership and both room modes'
 * calls that need no relay. Run by tests/c_programs.rs. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "roster_lock.h"

static int failures = 0;
#define CHECK(cond)                                                        \
  do {                                                                     \
    if (!(cond)) {                                                         \
      fprintf(stderr, "%s:%d: CHECK(%s) failed (last error: %s)\n",       \
              __FILE__, __LINE__, #cond,                                   \
              rl_last_error() ? rl_last_error() : "none");                 \
      failures++;                                                          \
    }                                                                      \
  } while (0)

static const char *PRIVATE_KEY =
    "1111111111111111111111111111111111111111111111111111111111111111";

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  const char *folder = argv[1];

  CHECK(rl_abi_version() == RL_ABI_VERSION);

  /* errors: status + message */
  char *out = NULL;
  CHECK(rl_public_key("zz", &out) == RL_ERROR);
  CHECK(out == NULL);
  CHECK(rl_last_error() && strstr(rl_last_error(), "hex"));
  CHECK(rl_public_key(NULL, &out) == RL_ERROR);
  CHECK(strstr(rl_last_error(), "NULL"));

  char *public_key = NULL;
  CHECK(rl_public_key(PRIVATE_KEY, &public_key) == RL_OK);
  CHECK(public_key && strlen(public_key) == 64);

  /* machine keys */
  char *generated = NULL, *signature = NULL, *signature_again = NULL;
  CHECK(rl_generate_private_key(&generated) == RL_OK);
  /* post-quantum by default: "ed25519-mldsa44:" + 64 bytes of seeds */
  CHECK(generated && strncmp(generated, "ed25519-mldsa44:", 16) == 0 && strlen(generated) == 16 + 128);
  CHECK(rl_sign_service_request(PRIVATE_KEY, "{\"service\":\"x\",\"t\":1.0}", &signature) == RL_OK);
  CHECK(signature && strlen(signature) == 128);
  /* canonical JSON: key order and 1.0 vs 1 don't change the signature */
  CHECK(rl_sign_service_request(PRIVATE_KEY, "{\"t\":1,\"service\":\"x\"}", &signature_again) == RL_OK);
  CHECK(signature && signature_again && strcmp(signature, signature_again) == 0);
  CHECK(rl_sign_service_request(PRIVATE_KEY, "not json", &out) == RL_ERROR);
  rl_free(generated);
  rl_free(signature);
  rl_free(signature_again);

  /* relay helpers */
  CHECK(rl_relay_urls("https://relay.example", "room-1", PRIVATE_KEY, 1765000000000, &out) == RL_OK);
  CHECK(out && strstr(out, "\"websocketUrl\":\"wss://relay.example/") && strstr(out, "sig="));
  rl_free(out);
  out = NULL;
  CHECK(rl_relay_parse_machines("not json", &out) == RL_ERROR);

  /* pieces */
  rl_pieces *pieces = NULL;
  CHECK(rl_pieces_open("{}", &pieces) == RL_ERROR);
  CHECK(strstr(rl_last_error(), "piecesFolder"));
  char options[4096];
  snprintf(options, sizeof options, "{\"piecesFolder\":\"%s\",\"staleClaimSeconds\":5}", folder);
  CHECK(rl_pieces_open(options, &pieces) == RL_OK);
  CHECK(pieces != NULL);

  /* nothing downloaded yet: located as NULL; unknown pieces are errors */
  const char *small_lock =
      "{\"engine\":{\"name\":\"e\",\"pieceDefinitions\":{\"stage\":{\"assets\":"
      "[{\"name\":\"art\",\"classification\":\"media\",\"glob\":[\"*.png\"]}]}}},"
      "\"rosters\":{\"stage\":[{\"id\":\"beach\",\"version\":{\"logic\":\"l\",\"media\":\"m\"}}]}}";
  out = (char *)1;
  CHECK(rl_pieces_locate(pieces, small_lock, "stage", "beach", &out) == RL_OK);
  CHECK(out == NULL);
  CHECK(rl_pieces_locate(pieces, small_lock, "stage", "nowhere", &out) == RL_ERROR);
  out = (char *)1;
  CHECK(rl_pieces_asset_files(pieces, small_lock, "stage", "beach", "art", &out) == RL_OK);
  CHECK(out == NULL);
  CHECK(rl_pieces_asset_files(pieces, small_lock, "stage", "beach", "music", &out) == RL_ERROR);
  CHECK(strstr(rl_last_error(), "no asset music"));

  /* external I/O room: the calls that need no relay */
  char setup[4096];
  snprintf(setup, sizeof setup,
           "{\"machines\":[{\"publicKey\":\"%s\",\"playerCount\":1}],"
           "\"ownPublicKey\":\"%s\",\"playerSelections\":{\"0\":{}},\"lock\":{}}",
           public_key, public_key);
  rl_room *room = NULL;
  CHECK(rl_room_new("{\"machines\":[]}", 0, &room) == RL_ERROR);
  CHECK(rl_room_new(setup, 0, &room) == RL_OK);
  CHECK(rl_room_handle_frame(room, "not json", 1) == RL_ERROR);
  rl_job *job = NULL;
  CHECK(!rl_room_next_job(room, &job));
  rl_room_tick(room, 2);
  rl_room_socket_closed(room, "test closed it");
  char *event = NULL;
  int failed_events = 0;
  while (rl_room_next_event(room, &event)) {
    if (strstr(event, "\"type\":\"failed\"")) failed_events++;
    rl_free(event);
  }
  CHECK(failed_events == 1);
  rl_room_free(room);

  /* freeing NULL is fine */
  rl_free(NULL);
  rl_pieces_free(NULL);
  rl_room_free(NULL);
  rl_room_client_free(NULL);
  rl_job_free(NULL);
  rl_job_result_free(NULL);
  CHECK(rl_job_run(NULL, NULL, NULL, NULL) == NULL);

  rl_free(public_key);
  rl_pieces_free(pieces);
  if (failures == 0) printf("ok\n");
  return failures == 0 ? 0 : 1;
}
