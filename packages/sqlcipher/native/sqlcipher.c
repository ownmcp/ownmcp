#define __STDC_WANT_LIB_EXT1__ 1
#include <math.h>
#include <node_api.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "sqlite3.h"

#ifdef _WIN32
#include <windows.h>
#include <delayimp.h>
static FARPROC WINAPI load_host(unsigned event, PDelayLoadInfo info) {
  if (event == dliNotePreLoadLibrary && _stricmp(info->szDll, "node.exe") == 0) return (FARPROC)GetModuleHandle(NULL);
  return NULL;
}
const PfnDliHook __pfnDliNotifyHook2 = load_host;
#endif

#define KEY_BYTES 32
#define KEY_LITERAL 68
#define SAFE_INTEGER 9007199254740991LL

typedef struct {
  sqlite3 *db;
  int refs;
} Connection;

typedef struct {
  sqlite3_stmt *stmt;
  Connection *connection;
} Statement;

static int64_t live_connections = 0;
static int64_t live_statements = 0;

static void scrub(void *data, size_t size) {
#if defined(_WIN32)
  SecureZeroMemory(data, size);
#elif defined(__APPLE__)
  memset_s(data, size, 0, size);
#else
  explicit_bzero(data, size);
#endif
}

static void release_connection(Connection *connection) {
  connection->refs -= 1;
  if (connection->refs == 0) free(connection);
}

static void throw_coded(napi_env env, const char *message, int code, int extended, int os, const char *operation) {
  napi_value error, text, primary, full, system, place;
  napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &text);
  napi_create_error(env, NULL, text, &error);
  napi_create_int32(env, code, &primary);
  napi_create_int32(env, extended, &full);
  napi_create_int32(env, os, &system);
  napi_create_string_utf8(env, operation, NAPI_AUTO_LENGTH, &place);
  napi_set_named_property(env, error, "code", primary);
  napi_set_named_property(env, error, "extendedCode", full);
  napi_set_named_property(env, error, "errno", full);
  napi_set_named_property(env, error, "osErrno", system);
  napi_set_named_property(env, error, "operation", place);
  napi_throw(env, error);
}

static void throw_sqlite(napi_env env, sqlite3 *db, int rc, const char *operation) {
  const char *message = db != NULL ? sqlite3_errmsg(db) : sqlite3_errstr(rc);
  int extended = db != NULL ? sqlite3_extended_errcode(db) : rc;
  throw_coded(env, message, extended & 0xff, extended, db != NULL ? sqlite3_system_errno(db) : 0, operation);
}

static int read_key(napi_env env, napi_value value, char out[KEY_LITERAL]) {
  bool typed = false;
  if (napi_is_typedarray(env, value, &typed) != napi_ok || !typed) return 0;
  napi_typedarray_type type;
  size_t length = 0;
  void *data = NULL;
  if (napi_get_typedarray_info(env, value, &type, &length, &data, NULL, NULL) != napi_ok) return 0;
  if (type != napi_uint8_array || length != KEY_BYTES || data == NULL) return 0;
  static const char hex[] = "0123456789abcdef";
  const uint8_t *bytes = data;
  out[0] = 'x';
  out[1] = '\'';
  for (size_t index = 0; index < KEY_BYTES; index++) {
    out[2 + index * 2] = hex[bytes[index] >> 4];
    out[3 + index * 2] = hex[bytes[index] & 15];
  }
  out[66] = '\'';
  out[67] = 0;
  return 1;
}

static char *read_text(napi_env env, napi_value value, size_t *length) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return NULL;
  if (napi_get_value_string_utf8(env, value, NULL, 0, length) != napi_ok) return NULL;
  char *text = malloc(*length + 1);
  if (text == NULL) return NULL;
  napi_get_value_string_utf8(env, value, text, *length + 1, length);
  return text;
}

static void finalize_connection(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  Connection *connection = data;
  if (connection->db != NULL) {
    sqlite3_close_v2(connection->db);
    connection->db = NULL;
    live_connections -= 1;
  }
  release_connection(connection);
}

static void finalize_statement(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  Statement *statement = data;
  if (statement->stmt != NULL) {
    sqlite3_finalize(statement->stmt);
    statement->stmt = NULL;
    live_statements -= 1;
  }
  release_connection(statement->connection);
  free(statement);
}

static napi_value open_keyed(napi_env env, napi_callback_info info, int flags, const char *operation, int fresh) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) return NULL;
  char key[KEY_LITERAL];
  if (argc < 2 || !read_key(env, argv[1], key)) {
    napi_throw_type_error(env, "KEY", "the key is a Uint8Array of 32 bytes");
    return NULL;
  }
  size_t length = 0;
  char *path = read_text(env, argv[0], &length);
  if (path == NULL || strlen(path) != length || length == 0) {
    free(path);
    scrub(key, sizeof key);
    napi_throw_type_error(env, "PATH", "the path is a nonempty string without NUL");
    return NULL;
  }
  sqlite3 *db = NULL;
  int rc = sqlite3_open_v2(path, &db, flags | SQLITE_OPEN_NOMUTEX | SQLITE_OPEN_EXRESCODE, NULL);
  free(path);
  if (rc != SQLITE_OK) {
    scrub(key, sizeof key);
    throw_sqlite(env, db, rc, operation);
    sqlite3_close(db);
    return NULL;
  }
  rc = sqlite3_key(db, key, KEY_LITERAL - 1);
  scrub(key, sizeof key);
  if (rc != SQLITE_OK) {
    throw_sqlite(env, db, rc, "key");
    sqlite3_close(db);
    return NULL;
  }
  rc = sqlite3_exec(db, "SELECT count(*) FROM sqlite_schema", NULL, NULL, NULL);
  if (rc != SQLITE_OK) {
    throw_sqlite(env, db, rc, "verify");
    sqlite3_close(db);
    return NULL;
  }
  if (fresh) {
    sqlite3_stmt *count = NULL;
    rc = sqlite3_prepare_v2(db, "PRAGMA page_count", -1, &count, NULL);
    int pages = rc == SQLITE_OK && sqlite3_step(count) == SQLITE_ROW ? sqlite3_column_int(count, 0) : -1;
    sqlite3_finalize(count);
    if (pages != 0) {
      if (pages < 0) throw_sqlite(env, db, rc == SQLITE_OK ? SQLITE_ERROR : rc, operation);
      else throw_coded(env, "the file already holds a database", SQLITE_CANTOPEN, SQLITE_CANTOPEN, 0, "exists");
      sqlite3_close(db);
      return NULL;
    }
  }
  Connection *connection = malloc(sizeof(Connection));
  if (connection == NULL) {
    sqlite3_close(db);
    napi_throw_error(env, "MEMORY", "the connection could not be allocated");
    return NULL;
  }
  connection->db = db;
  connection->refs = 1;
  live_connections += 1;
  napi_value external;
  if (napi_create_external(env, connection, finalize_connection, NULL, &external) != napi_ok) {
    finalize_connection(env, connection, NULL);
    return NULL;
  }
  return external;
}

static napi_value open_existing(napi_env env, napi_callback_info info) {
  return open_keyed(env, info, SQLITE_OPEN_READWRITE, "open", 0);
}

static napi_value create(napi_env env, napi_callback_info info) {
  return open_keyed(env, info, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, "create", 1);
}

static Connection *connection_arg(napi_env env, napi_value value) {
  Connection *connection = NULL;
  napi_valuetype type;
  if (napi_typeof(env, value, &type) == napi_ok && type == napi_external) napi_get_value_external(env, value, (void **)&connection);
  if (connection == NULL || connection->db == NULL) {
    throw_coded(env, "the connection is closed", SQLITE_MISUSE, SQLITE_MISUSE, 0, "connection");
    return NULL;
  }
  return connection;
}

static Statement *statement_arg(napi_env env, napi_value value) {
  Statement *statement = NULL;
  napi_valuetype type;
  if (napi_typeof(env, value, &type) == napi_ok && type == napi_external) napi_get_value_external(env, value, (void **)&statement);
  if (statement == NULL || statement->stmt == NULL) {
    throw_coded(env, "the statement is finalized", SQLITE_MISUSE, SQLITE_MISUSE, 0, "statement");
    return NULL;
  }
  if (statement->connection->db == NULL) {
    throw_coded(env, "the connection is closed", SQLITE_MISUSE, SQLITE_MISUSE, 0, "connection");
    return NULL;
  }
  return statement;
}

static napi_value close_connection(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) return NULL;
  Connection *connection = connection_arg(env, argv[0]);
  if (connection == NULL) return NULL;
  int rc = sqlite3_close(connection->db);
  if (rc != SQLITE_OK) {
    throw_sqlite(env, connection->db, rc, "close");
    return NULL;
  }
  connection->db = NULL;
  live_connections -= 1;
  return NULL;
}

static int has_text(const char *tail) {
  for (; tail != NULL && *tail != 0; tail++) {
    if (*tail != ' ' && *tail != '\t' && *tail != '\n' && *tail != '\r' && *tail != ';') return 1;
  }
  return 0;
}

static napi_value prepare(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) return NULL;
  Connection *connection = connection_arg(env, argv[0]);
  if (connection == NULL) return NULL;
  size_t length = 0;
  char *sql = argc > 1 ? read_text(env, argv[1], &length) : NULL;
  if (sql == NULL) {
    napi_throw_type_error(env, "SQL", "the SQL is a string");
    return NULL;
  }
  sqlite3_stmt *stmt = NULL;
  const char *tail = NULL;
  int rc = sqlite3_prepare_v3(connection->db, sql, (int)length, SQLITE_PREPARE_PERSISTENT, &stmt, &tail);
  int trailing = rc == SQLITE_OK && has_text(tail);
  free(sql);
  if (rc != SQLITE_OK) {
    throw_sqlite(env, connection->db, rc, "prepare");
    return NULL;
  }
  if (stmt == NULL || trailing) {
    sqlite3_finalize(stmt);
    throw_coded(env, stmt == NULL ? "the SQL holds no statement" : "the SQL holds more than one statement", SQLITE_MISUSE, SQLITE_MISUSE, 0, "prepare");
    return NULL;
  }
  Statement *statement = malloc(sizeof(Statement));
  if (statement == NULL) {
    sqlite3_finalize(stmt);
    napi_throw_error(env, "MEMORY", "the statement could not be allocated");
    return NULL;
  }
  statement->stmt = stmt;
  statement->connection = connection;
  connection->refs += 1;
  live_statements += 1;
  napi_value external;
  if (napi_create_external(env, statement, finalize_statement, NULL, &external) != napi_ok) {
    finalize_statement(env, statement, NULL);
    return NULL;
  }
  return external;
}

static int reject(napi_env env, sqlite3_stmt *stmt, int code, const char *message) {
  sqlite3_clear_bindings(stmt);
  throw_coded(env, message, code, code, 0, "bind");
  return 0;
}

static int bind_one(napi_env env, sqlite3_stmt *stmt, int index, napi_value item) {
  napi_valuetype type;
  napi_typeof(env, item, &type);
  int rc = SQLITE_OK;
  if (type == napi_null) {
    rc = sqlite3_bind_null(stmt, index);
  } else if (type == napi_number) {
    double number = 0;
    napi_get_value_double(env, item, &number);
    if (!isfinite(number)) return reject(env, stmt, SQLITE_MISMATCH, "a number parameter is not finite");
    if (floor(number) == number) {
      if (fabs(number) > (double)SAFE_INTEGER) return reject(env, stmt, SQLITE_MISMATCH, "an integral number parameter is not a safe integer; pass a bigint");
      rc = sqlite3_bind_int64(stmt, index, (int64_t)number);
    } else {
      rc = sqlite3_bind_double(stmt, index, number);
    }
  } else if (type == napi_bigint) {
    int64_t value = 0;
    bool lossless = false;
    napi_get_value_bigint_int64(env, item, &value, &lossless);
    if (!lossless) return reject(env, stmt, SQLITE_MISMATCH, "a bigint parameter lies outside the signed 64-bit range");
    rc = sqlite3_bind_int64(stmt, index, value);
  } else if (type == napi_string) {
    size_t length = 0;
    napi_get_value_string_utf8(env, item, NULL, 0, &length);
    char *text = sqlite3_malloc64(length + 1);
    if (text == NULL) return reject(env, stmt, SQLITE_NOMEM, "a text parameter could not be allocated");
    napi_get_value_string_utf8(env, item, text, length + 1, &length);
    rc = sqlite3_bind_text64(stmt, index, text, length, sqlite3_free, SQLITE_UTF8);
  } else if (type == napi_object) {
    bool typed = false;
    napi_is_typedarray(env, item, &typed);
    napi_typedarray_type kind = napi_int8_array;
    size_t length = 0;
    void *data = NULL;
    if (typed) napi_get_typedarray_info(env, item, &kind, &length, &data, NULL, NULL);
    if (!typed || kind != napi_uint8_array) return reject(env, stmt, SQLITE_MISMATCH, "an object parameter is not a Uint8Array");
    rc = length == 0 ? sqlite3_bind_zeroblob(stmt, index, 0) : sqlite3_bind_blob64(stmt, index, data, length, SQLITE_TRANSIENT);
  } else {
    return reject(env, stmt, SQLITE_MISMATCH, "a parameter is not null, a number, a bigint, a string or a Uint8Array");
  }
  if (rc != SQLITE_OK) {
    sqlite3_clear_bindings(stmt);
    throw_sqlite(env, sqlite3_db_handle(stmt), rc, "bind");
    return 0;
  }
  return 1;
}

static int bind_all(napi_env env, sqlite3_stmt *stmt, napi_value params) {
  sqlite3_reset(stmt);
  sqlite3_clear_bindings(stmt);
  uint32_t count = 0;
  napi_valuetype type;
  napi_typeof(env, params, &type);
  bool array = false;
  if (type != napi_undefined) {
    napi_is_array(env, params, &array);
    if (!array) return reject(env, stmt, SQLITE_MISMATCH, "the parameters are an array");
    napi_get_array_length(env, params, &count);
  }
  if ((int64_t)count != sqlite3_bind_parameter_count(stmt)) return reject(env, stmt, SQLITE_RANGE, "the number of parameters differs from the statement");
  for (uint32_t index = 0; index < count; index++) {
    napi_value item;
    if (napi_get_element(env, params, index, &item) != napi_ok) {
      sqlite3_clear_bindings(stmt);
      bool pending = false;
      napi_is_exception_pending(env, &pending);
      if (!pending) throw_coded(env, "a parameter could not be read", SQLITE_MISUSE, SQLITE_MISUSE, 0, "bind");
      return 0;
    }
    if (!bind_one(env, stmt, (int)index + 1, item)) return 0;
  }
  return 1;
}

static napi_value integer_value(napi_env env, int64_t number) {
  napi_value value;
  if (number > SAFE_INTEGER || number < -SAFE_INTEGER) napi_create_bigint_int64(env, number, &value);
  else napi_create_int64(env, number, &value);
  return value;
}

static napi_value column_value(napi_env env, sqlite3_stmt *stmt, int column) {
  napi_value value;
  switch (sqlite3_column_type(stmt, column)) {
    case SQLITE_INTEGER:
      return integer_value(env, sqlite3_column_int64(stmt, column));
    case SQLITE_FLOAT:
      napi_create_double(env, sqlite3_column_double(stmt, column), &value);
      return value;
    case SQLITE_TEXT: {
      const char *text = (const char *)sqlite3_column_text(stmt, column);
      napi_create_string_utf8(env, text == NULL ? "" : text, (size_t)sqlite3_column_bytes(stmt, column), &value);
      return value;
    }
    case SQLITE_BLOB: {
      const void *blob = sqlite3_column_blob(stmt, column);
      size_t length = (size_t)sqlite3_column_bytes(stmt, column);
      void *target = NULL;
      napi_value buffer;
      napi_create_arraybuffer(env, length, &target, &buffer);
      if (length > 0) memcpy(target, blob, length);
      napi_create_typedarray(env, napi_uint8_array, length, buffer, 0, &value);
      return value;
    }
    default:
      napi_get_null(env, &value);
      return value;
  }
}

typedef enum { ROWS_AS_OBJECTS, ROWS_AS_ARRAYS, ROWS_DISCARDED } Shape;

static napi_value step_all(napi_env env, napi_callback_info info, Shape shape) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) return NULL;
  Statement *statement = statement_arg(env, argv[0]);
  if (statement == NULL) return NULL;
  napi_value params;
  if (argc > 1) params = argv[1];
  else napi_get_undefined(env, &params);
  sqlite3_stmt *stmt = statement->stmt;
  if (!bind_all(env, stmt, params)) return NULL;
  napi_value rows;
  napi_create_array(env, &rows);
  uint32_t count = 0;
  int columns = sqlite3_column_count(stmt);
  int rc;
  while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
    if (shape == ROWS_DISCARDED) continue;
    napi_value row;
    if (shape == ROWS_AS_OBJECTS) napi_create_object(env, &row);
    else napi_create_array_with_length(env, (size_t)columns, &row);
    for (int column = 0; column < columns; column++) {
      napi_value value = column_value(env, stmt, column);
      if (shape == ROWS_AS_OBJECTS) napi_set_named_property(env, row, sqlite3_column_name(stmt, column), value);
      else napi_set_element(env, row, (uint32_t)column, value);
    }
    napi_set_element(env, rows, count++, row);
  }
  if (rc != SQLITE_DONE) {
    throw_sqlite(env, statement->connection->db, rc, "step");
    sqlite3_reset(stmt);
    sqlite3_clear_bindings(stmt);
    return NULL;
  }
  sqlite3_reset(stmt);
  sqlite3_clear_bindings(stmt);
  if (shape != ROWS_DISCARDED) return rows;
  napi_value result, changes;
  napi_create_object(env, &result);
  napi_create_int64(env, sqlite3_changes64(statement->connection->db), &changes);
  napi_set_named_property(env, result, "changes", changes);
  napi_set_named_property(env, result, "lastInsertRowid", integer_value(env, sqlite3_last_insert_rowid(statement->connection->db)));
  return result;
}

static napi_value all(napi_env env, napi_callback_info info) {
  return step_all(env, info, ROWS_AS_OBJECTS);
}

static napi_value values(napi_env env, napi_callback_info info) {
  return step_all(env, info, ROWS_AS_ARRAYS);
}

static napi_value run(napi_env env, napi_callback_info info) {
  return step_all(env, info, ROWS_DISCARDED);
}

static napi_value finalize(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) return NULL;
  Statement *statement = NULL;
  napi_valuetype type;
  if (napi_typeof(env, argv[0], &type) == napi_ok && type == napi_external) napi_get_value_external(env, argv[0], (void **)&statement);
  if (statement == NULL) {
    throw_coded(env, "the value is not a statement", SQLITE_MISUSE, SQLITE_MISUSE, 0, "statement");
    return NULL;
  }
  if (statement->stmt != NULL) {
    sqlite3_finalize(statement->stmt);
    statement->stmt = NULL;
    live_statements -= 1;
  }
  return NULL;
}

static napi_value in_transaction(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) return NULL;
  Connection *connection = connection_arg(env, argv[0]);
  if (connection == NULL) return NULL;
  napi_value value;
  napi_get_boolean(env, sqlite3_get_autocommit(connection->db) == 0, &value);
  return value;
}

static napi_value stats(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result, connections, statements;
  napi_create_object(env, &result);
  napi_create_int64(env, live_connections, &connections);
  napi_create_int64(env, live_statements, &statements);
  napi_set_named_property(env, result, "connections", connections);
  napi_set_named_property(env, result, "statements", statements);
  return result;
}

static void set_text(napi_env env, napi_value target, const char *name, const char *text) {
  napi_value value;
  napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &value);
  napi_set_named_property(env, target, name, value);
}

static void set_flag(napi_env env, napi_value target, const char *name, int flag) {
  napi_value value;
  napi_get_boolean(env, flag != 0, &value);
  napi_set_named_property(env, target, name, value);
}

static napi_value describe(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result, built, runtime;
  napi_create_object(env, &result);
  set_text(env, result, "sourceId", sqlite3_sourceid());
  set_text(env, result, "libVersion", sqlite3_libversion());
  sqlite3 *db = NULL;
  sqlite3_stmt *stmt = NULL;
  const char *version = "";
  if (sqlite3_open_v2(":memory:", &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOMUTEX, NULL) == SQLITE_OK &&
      sqlite3_prepare_v2(db, "PRAGMA cipher_version", -1, &stmt, NULL) == SQLITE_OK && sqlite3_step(stmt) == SQLITE_ROW) {
    version = (const char *)sqlite3_column_text(stmt, 0);
  }
  set_text(env, result, "cipherVersion", version == NULL ? "" : version);
  sqlite3_finalize(stmt);
  sqlite3_close(db);
#ifdef SQLCIPHER_CRYPTO_LIBTOMCRYPT
  set_text(env, result, "cipherProvider", "libtomcrypt");
#else
  set_text(env, result, "cipherProvider", "");
#endif
  set_flag(env, result, "codec", sqlite3_compileoption_used("HAS_CODEC"));
  set_flag(env, result, "fts5", sqlite3_compileoption_used("ENABLE_FTS5"));
  set_flag(env, result, "memoryTempStore", sqlite3_compileoption_used("TEMP_STORE=2"));
#ifdef SQLITE_EXTRA_INIT_MUTEXED
  set_flag(env, result, "initMutexed", 1);
#else
  set_flag(env, result, "initMutexed", 0);
#endif
  uint32_t version_number = 0;
  napi_get_version(env, &version_number);
  napi_create_uint32(env, NAPI_VERSION, &built);
  napi_create_uint32(env, version_number, &runtime);
  napi_set_named_property(env, result, "nodeApiBuilt", built);
  napi_set_named_property(env, result, "nodeApiRuntime", runtime);
  return result;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
    {"openExisting", NULL, open_existing, NULL, NULL, NULL, napi_default, NULL},
    {"create", NULL, create, NULL, NULL, NULL, napi_default, NULL},
    {"close", NULL, close_connection, NULL, NULL, NULL, napi_default, NULL},
    {"prepare", NULL, prepare, NULL, NULL, NULL, napi_default, NULL},
    {"all", NULL, all, NULL, NULL, NULL, napi_default, NULL},
    {"values", NULL, values, NULL, NULL, NULL, napi_default, NULL},
    {"run", NULL, run, NULL, NULL, NULL, napi_default, NULL},
    {"finalize", NULL, finalize, NULL, NULL, NULL, napi_default, NULL},
    {"inTransaction", NULL, in_transaction, NULL, NULL, NULL, napi_default, NULL},
    {"stats", NULL, stats, NULL, NULL, NULL, napi_default, NULL},
    {"info", NULL, describe, NULL, NULL, NULL, napi_default, NULL},
  };
  napi_define_properties(env, exports, sizeof properties / sizeof *properties, properties);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
