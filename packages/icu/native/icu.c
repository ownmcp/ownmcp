#include <stdlib.h>
#include <string.h>

#include "unicode/icudataver.h"
#include "unicode/ubrk.h"
#include "unicode/udata.h"
#include "unicode/uchar.h"
#include "unicode/unorm2.h"
#include "unicode/utf16.h"
#include "unicode/uversion.h"

#if defined(_WIN32)
#define OWNMCP_EXPORT __declspec(dllexport)
#else
#define OWNMCP_EXPORT __attribute__((visibility("default")))
#endif

static void *common_data = NULL;

OWNMCP_EXPORT int32_t ownmcp_icu_init(const uint8_t *data, int32_t length) {
  if (common_data != NULL) return U_ZERO_ERROR;
  if (data == NULL || length <= 0) return U_ILLEGAL_ARGUMENT_ERROR;
  void *copy = malloc((size_t)length);
  if (copy == NULL) return U_MEMORY_ALLOCATION_ERROR;
  memcpy(copy, data, (size_t)length);
  UErrorCode status = U_ZERO_ERROR;
  udata_setCommonData(copy, &status);
  if (U_FAILURE(status)) {
    free(copy);
    return status;
  }
  common_data = copy;
  return status;
}

OWNMCP_EXPORT int32_t ownmcp_icu_versions(uint8_t *out) {
  UErrorCode status = U_ZERO_ERROR;
  u_getVersion(out);
  u_getUnicodeVersion(out + U_MAX_VERSION_LENGTH);
  u_getDataVersion(out + 2 * U_MAX_VERSION_LENGTH, &status);
  return status;
}

static UBool boundary_at(const UNormalizer2 *nfc, const UChar *source, int32_t length, int32_t index) {
  if (index >= length) return true;
  UChar32 c;
  U16_GET(source, 0, index, length, c);
  return unorm2_hasBoundaryBefore(nfc, c);
}

typedef struct {
  UChar *units;
  int32_t length;
  int32_t capacity;
} Buffer;

static UErrorCode normalize_append(const UNormalizer2 *nfc, const UChar *source, int32_t length, Buffer *buffer) {
  UErrorCode error = U_ZERO_ERROR;
  int32_t room = buffer->capacity - buffer->length;
  int32_t produced = unorm2_normalize(nfc, source, length, room > 0 ? buffer->units + buffer->length : NULL, room, &error);
  if (error == U_BUFFER_OVERFLOW_ERROR) {
    int32_t capacity = 2 * (buffer->length + produced) + 16;
    UChar *grown = realloc(buffer->units, sizeof(UChar) * (size_t)capacity);
    if (grown == NULL) return U_MEMORY_ALLOCATION_ERROR;
    buffer->units = grown;
    buffer->capacity = capacity;
    error = U_ZERO_ERROR;
    produced = unorm2_normalize(nfc, source, length, buffer->units + buffer->length, buffer->capacity - buffer->length, &error);
  }
  if (U_FAILURE(error)) return error;
  buffer->length += produced;
  return U_ZERO_ERROR;
}

static void record(int32_t *map, int32_t mapCapacity, int32_t *entries, int32_t original, int32_t normalized) {
  if (*entries + 2 <= mapCapacity) {
    map[*entries] = original;
    map[*entries + 1] = normalized;
  }
  *entries += 2;
}

static UErrorCode record_piece(const UNormalizer2 *nfc, const UChar *source, int32_t start, int32_t end, int32_t normalized, int32_t *map, int32_t mapCapacity, int32_t *entries) {
  UErrorCode error = U_ZERO_ERROR;
  UBool unchanged = unorm2_isNormalized(nfc, source + start, end - start, &error);
  if (U_FAILURE(error)) return error;
  int32_t mapped = unchanged ? end - start : 1;
  for (int32_t unit = 0; unit < mapped; unit += 1) record(map, mapCapacity, entries, start + unit, normalized + unit);
  return U_ZERO_ERROR;
}

static int32_t piece_end(UBreakIterator *graphemes, int32_t start, int32_t end) {
  int32_t next = ubrk_following(graphemes, start);
  return next == UBRK_DONE || next > end ? end : next;
}

OWNMCP_EXPORT int32_t ownmcp_icu_nfc(const UChar *source, int32_t length, UChar *target, int32_t capacity, int32_t *map, int32_t mapCapacity, int32_t *mapLength, int32_t *fallbacks, int32_t *status) {
  UErrorCode error = U_ZERO_ERROR;
  const UNormalizer2 *nfc = unorm2_getNFCInstance(&error);
  if (U_FAILURE(error)) {
    *status = error;
    return 0;
  }
  UBreakIterator *graphemes = ubrk_open(UBRK_CHARACTER, "", source, length, &error);
  if (U_FAILURE(error)) {
    *status = error;
    return 0;
  }
  Buffer whole = {NULL, 0, 0};
  Buffer pieces = {NULL, 0, 0};
  int32_t written = 0;
  int32_t entries = 0;
  int32_t start = 0;
  *fallbacks = 0;
  while (start < length && U_SUCCESS(error)) {
    int32_t end = start;
    U16_FWD_1(source, end, length);
    while (!boundary_at(nfc, source, length, end)) U16_FWD_1(source, end, length);
    whole.length = 0;
    error = normalize_append(nfc, source + start, end - start, &whole);
    int32_t mark = entries;
    UBool split = piece_end(graphemes, start, end) < end;
    if (U_SUCCESS(error) && split) {
      pieces.length = 0;
      for (int32_t piece = start; piece < end && U_SUCCESS(error);) {
        int32_t next = piece_end(graphemes, piece, end);
        int32_t normalized = written + pieces.length;
        error = normalize_append(nfc, source + piece, next - piece, &pieces);
        if (U_SUCCESS(error)) error = record_piece(nfc, source, piece, next, normalized, map, mapCapacity, &entries);
        piece = next;
      }
      if (U_SUCCESS(error) && (pieces.length != whole.length || memcmp(pieces.units, whole.units, sizeof(UChar) * (size_t)whole.length) != 0)) {
        *fallbacks += 1;
        entries = mark;
        record(map, mapCapacity, &entries, start, written);
      }
    } else if (U_SUCCESS(error)) {
      error = record_piece(nfc, source, start, end, written, map, mapCapacity, &entries);
    }
    if (U_SUCCESS(error) && written + whole.length <= capacity && whole.length > 0) memcpy(target + written, whole.units, sizeof(UChar) * (size_t)whole.length);
    written += whole.length;
    start = end;
  }
  ubrk_close(graphemes);
  free(whole.units);
  free(pieces.units);
  if (U_FAILURE(error)) {
    *status = error;
    return 0;
  }
  record(map, mapCapacity, &entries, length, written);
  *mapLength = entries;
  *status = entries > mapCapacity || written > capacity ? U_BUFFER_OVERFLOW_ERROR : U_ZERO_ERROR;
  return written;
}

OWNMCP_EXPORT int32_t ownmcp_icu_graphemes(const UChar *source, int32_t length, int32_t *out, int32_t capacity, int32_t *status) {
  UErrorCode error = U_ZERO_ERROR;
  UBreakIterator *iterator = ubrk_open(UBRK_CHARACTER, "", source, length, &error);
  if (U_FAILURE(error)) {
    *status = error;
    return 0;
  }
  int32_t count = 0;
  for (int32_t position = ubrk_first(iterator); position != UBRK_DONE; position = ubrk_next(iterator)) {
    if (count < capacity) out[count] = position;
    count += 1;
  }
  ubrk_close(iterator);
  *status = count > capacity ? U_BUFFER_OVERFLOW_ERROR : U_ZERO_ERROR;
  return count;
}
