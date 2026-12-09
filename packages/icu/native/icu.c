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

OWNMCP_EXPORT int32_t ownmcp_icu_nfc(const UChar *source, int32_t length, UChar *target, int32_t capacity, int32_t *map, int32_t mapCapacity, int32_t *mapLength, int32_t *status) {
  UErrorCode error = U_ZERO_ERROR;
  const UNormalizer2 *nfc = unorm2_getNFCInstance(&error);
  if (U_FAILURE(error)) {
    *status = error;
    return 0;
  }
  int32_t written = 0;
  int32_t entries = 0;
  int32_t start = 0;
  UBool overflow = false;
  while (start < length) {
    int32_t end = start;
    U16_FWD_1(source, end, length);
    while (!boundary_at(nfc, source, length, end)) U16_FWD_1(source, end, length);
    UErrorCode check = U_ZERO_ERROR;
    UBool unchanged = unorm2_isNormalized(nfc, source + start, end - start, &check);
    if (U_FAILURE(check)) {
      *status = check;
      return 0;
    }
    int32_t mapped = unchanged ? end - start : 1;
    for (int32_t unit = 0; unit < mapped; unit += 1) {
      if (entries + 2 <= mapCapacity) {
        map[entries] = start + unit;
        map[entries + 1] = written + unit;
      } else {
        overflow = true;
      }
      entries += 2;
    }
    UErrorCode segment = U_ZERO_ERROR;
    int32_t room = written < capacity ? capacity - written : 0;
    int32_t produced = unorm2_normalize(nfc, source + start, end - start, room > 0 ? target + written : NULL, room, &segment);
    if (segment == U_BUFFER_OVERFLOW_ERROR) {
      overflow = true;
    } else if (U_FAILURE(segment)) {
      *status = segment;
      return 0;
    }
    written += produced;
    start = end;
  }
  if (entries + 2 <= mapCapacity) {
    map[entries] = length;
    map[entries + 1] = written;
  } else {
    overflow = true;
  }
  entries += 2;
  *mapLength = entries;
  *status = overflow ? U_BUFFER_OVERFLOW_ERROR : U_ZERO_ERROR;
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
