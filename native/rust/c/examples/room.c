/*
 * Joins one relay room through librosterlock's room client - the C
 * counterpart of roster-lock-room, used by the live-relay test in
 * core/machine-conformance.
 *
 * stdin: one JSON object, both the pieces options and the room request:
 *   { relayUrl, roomId, privateKey, playerSelections, lock, gameControlled?,
 *     piecesFolder, bundledFolders?, staleClaimSeconds? }
 * Events go to stderr; the last one ("completed" or "failed") also to
 * stdout. Exit status 0 when the room completed.
 *
 *   cc room.c -I../include -L<target>/release -lrosterlock -o room
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "roster_lock.h"

static char *read_all(FILE *file) {
  size_t size = 0, capacity = 1 << 16;
  char *text = malloc(capacity);
  size_t n;
  while (text && (n = fread(text + size, 1, capacity - size - 1, file)) > 0) {
    size += n;
    if (capacity - size - 1 == 0) text = realloc(text, capacity *= 2);
  }
  if (text) text[size] = '\0';
  return text;
}

static int fail(const char *what) {
  const char *error = rl_last_error();
  /* error text is library-escaped JSON-safe enough for this test tool */
  printf("{\"type\":\"failed\",\"reason\":\"%s: %s\"}\n", what, error ? error : "?");
  return 1;
}

int main(void) {
  if (rl_abi_version() != RL_ABI_VERSION) {
    fprintf(stderr, "header is ABI %d, library %u\n", RL_ABI_VERSION, rl_abi_version());
    return 2;
  }
  char *input = read_all(stdin);
  if (!input) return 2;

  rl_pieces *pieces = NULL;
  if (rl_pieces_open(input, &pieces) != RL_OK) return fail("pieces");
  rl_room_client *client = NULL;
  if (rl_room_client_start(input, pieces, &client) != RL_OK) return fail("start");
  free(input);

  int status = 1;
  for (;;) {
    char *event = NULL;
    if (!rl_room_client_next_event(client, 1000, &event)) continue;
    fprintf(stderr, "[room.c] %s\n", event);
    bool completed = strstr(event, "{\"type\":\"completed\"") == event;
    bool failed = strstr(event, "{\"type\":\"failed\"") == event;
    if (completed || failed) {
      printf("%s\n", event);
      status = completed ? 0 : 1;
      rl_free(event);
      break;
    }
    rl_free(event);
  }
  rl_room_client_free(client);
  rl_pieces_free(pieces);
  return status;
}
