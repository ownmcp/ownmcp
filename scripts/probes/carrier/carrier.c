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

typedef struct {
  sqlite3 *db;
} Connection;

typedef struct {
  sqlite3_stmt *stmt;
  Connection *connection;
} Statement;

#define CHECK(call)                                                             \
  do {                                                                          \
    if ((call) != napi_ok) {                                                    \
      napi_throw_error(env, "NAPI", #call);                                     \
      return NULL;                                                              \
    }                                                                           \
  } while (0)

static napi_value throw_sqlite(napi_env env, sqlite3 *db, int rc, const char *where) {
  napi_value error, message, code, extended, os, place;
  const char *text = db ? sqlite3_errmsg(db) : sqlite3_errstr(rc);
  napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &message);
  napi_create_error(env, NULL, message, &error);
  napi_create_int32(env, rc & 0xff, &code);
  napi_create_int32(env, db ? sqlite3_extended_errcode(db) : rc, &extended);
  napi_create_int32(env, db ? sqlite3_system_errno(db) : 0, &os);
  napi_create_string_utf8(env, where, NAPI_AUTO_LENGTH, &place);
  napi_set_named_property(env, error, "code", code);
  napi_set_named_property(env, error, "extendedCode", extended);
  napi_set_named_property(env, error, "osErrno", os);
  napi_set_named_property(env, error, "operation", place);
  napi_throw(env, error);
  return NULL;
}

static char *read_string(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) return NULL;
  char *text = malloc(length + 1);
  napi_get_value_string_utf8(env, value, text, length + 1, &length);
  return text;
}

static int read_key(napi_env env, napi_value value, char out[68]) {
  bool typed = false;
  napi_is_typedarray(env, value, &typed);
  if (!typed) return 0;
  napi_typedarray_type type;
  size_t length;
  void *data;
  napi_get_typedarray_info(env, value, &type, &length, &data, NULL, NULL);
  if (type != napi_uint8_array || length != 32) return 0;
  static const char hex[] = "0123456789abcdef";
  out[0] = 'x';
  out[1] = '\'';
  for (size_t i = 0; i < 32; i++) {
    out[2 + i * 2] = hex[((uint8_t *)data)[i] >> 4];
    out[3 + i * 2] = hex[((uint8_t *)data)[i] & 15];
  }
  out[66] = '\'';
  out[67] = 0;
  return 1;
}

static napi_value wrap_connection(napi_env env, sqlite3 *db) {
  Connection *connection = malloc(sizeof(Connection));
  connection->db = db;
  napi_value external;
  CHECK(napi_create_external(env, connection, NULL, NULL, &external));
  return external;
}

static Connection *unwrap_connection(napi_env env, napi_value value) {
  Connection *connection = NULL;
  napi_get_value_external(env, value, (void **)&connection);
  return connection;
}

static napi_value open_keyed(napi_env env, napi_callback_info info, int flags, const char *where) {
  size_t argc = 2;
  napi_value argv[2];
  CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  char key[68];
  if (argc < 2 || !read_key(env, argv[1], key)) {
    napi_throw_type_error(env, "KEY", "key must be a Uint8Array of 32 bytes");
    return NULL;
  }
  char *path = read_string(env, argv[0]);
  sqlite3 *db = NULL;
  int rc = sqlite3_open_v2(path, &db, flags | SQLITE_OPEN_NOMUTEX | SQLITE_OPEN_EXRESCODE, NULL);
  free(path);
  if (rc != SQLITE_OK) {
    napi_value error = throw_sqlite(env, db, rc, where);
    sqlite3_close(db);
    return error;
  }
  rc = sqlite3_key(db, key, (int)strlen(key));
  memset(key, 0, sizeof key);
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
  return wrap_connection(env, db);
}

static napi_value open_existing(napi_env env, napi_callback_info info) {
  return open_keyed(env, info, SQLITE_OPEN_READWRITE, "open");
}

static napi_value create(napi_env env, napi_callback_info info) {
  return open_keyed(env, info, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, "create");
}

static napi_value close_connection(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  Connection *connection = unwrap_connection(env, argv[0]);
  if (!connection || !connection->db) {
    napi_throw_error(env, "CLOSED", "connection is closed");
    return NULL;
  }
  int rc = sqlite3_close(connection->db);
  if (rc != SQLITE_OK) return throw_sqlite(env, connection->db, rc, "close");
  connection->db = NULL;
  return NULL;
}

static napi_value prepare(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  Connection *connection = unwrap_connection(env, argv[0]);
  if (!connection || !connection->db) {
    napi_throw_error(env, "CLOSED", "connection is closed");
    return NULL;
  }
  char *sql = read_string(env, argv[1]);
  sqlite3_stmt *stmt = NULL;
  int rc = sqlite3_prepare_v3(connection->db, sql, -1, SQLITE_PREPARE_PERSISTENT, &stmt, NULL);
  free(sql);
  if (rc != SQLITE_OK) return throw_sqlite(env, connection->db, rc, "prepare");
  Statement *statement = malloc(sizeof(Statement));
  statement->stmt = stmt;
  statement->connection = connection;
  napi_value external;
  CHECK(napi_create_external(env, statement, NULL, NULL, &external));
  return external;
}

static int bind_all(napi_env env, Statement *statement, napi_value params) {
  sqlite3_reset(statement->stmt);
  sqlite3_clear_bindings(statement->stmt);
  uint32_t count = 0;
  bool is_array = false;
  napi_is_array(env, params, &is_array);
  if (!is_array) return SQLITE_OK;
  napi_get_array_length(env, params, &count);
  for (uint32_t i = 0; i < count; i++) {
    napi_value item;
    napi_get_element(env, params, i, &item);
    napi_valuetype type;
    napi_typeof(env, item, &type);
    int rc = SQLITE_OK;
    int index = (int)i + 1;
    bool typed = false;
    napi_is_typedarray(env, item, &typed);
    if (type == napi_null || type == napi_undefined) {
      rc = sqlite3_bind_null(statement->stmt, index);
    } else if (type == napi_number) {
      double number;
      napi_get_value_double(env, item, &number);
      if (number == (double)(int64_t)number) rc = sqlite3_bind_int64(statement->stmt, index, (int64_t)number);
      else rc = sqlite3_bind_double(statement->stmt, index, number);
    } else if (type == napi_bigint) {
      int64_t big;
      bool lossless;
      napi_get_value_bigint_int64(env, item, &big, &lossless);
      rc = sqlite3_bind_int64(statement->stmt, index, big);
    } else if (type == napi_string) {
      char *text = read_string(env, item);
      rc = sqlite3_bind_text(statement->stmt, index, text, -1, free);
    } else if (typed) {
      size_t length;
      void *data;
      napi_get_typedarray_info(env, item, NULL, &length, &data, NULL, NULL);
      rc = sqlite3_bind_blob(statement->stmt, index, data, (int)length, SQLITE_TRANSIENT);
    } else {
      return SQLITE_MISMATCH;
    }
    if (rc != SQLITE_OK) return rc;
  }
  return SQLITE_OK;
}

static napi_value column_value(napi_env env, sqlite3_stmt *stmt, int column) {
  napi_value value;
  switch (sqlite3_column_type(stmt, column)) {
    case SQLITE_INTEGER: {
      int64_t number = sqlite3_column_int64(stmt, column);
      if (number > 9007199254740991LL || number < -9007199254740991LL) napi_create_bigint_int64(env, number, &value);
      else napi_create_int64(env, number, &value);
      break;
    }
    case SQLITE_FLOAT:
      napi_create_double(env, sqlite3_column_double(stmt, column), &value);
      break;
    case SQLITE_TEXT:
      napi_create_string_utf8(env, (const char *)sqlite3_column_text(stmt, column), (size_t)sqlite3_column_bytes(stmt, column), &value);
      break;
    case SQLITE_BLOB: {
      int length = sqlite3_column_bytes(stmt, column);
      void *target;
      napi_value buffer;
      napi_create_arraybuffer(env, (size_t)length, &target, &buffer);
      if (length > 0) memcpy(target, sqlite3_column_blob(stmt, column), (size_t)length);
      napi_create_typedarray(env, napi_uint8_array, (size_t)length, buffer, 0, &value);
      break;
    }
    default:
      napi_get_null(env, &value);
  }
  return value;
}

static Statement *statement_arg(napi_env env, napi_callback_info info, napi_value *params) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) return NULL;
  Statement *statement = NULL;
  napi_get_value_external(env, argv[0], (void **)&statement);
  if (argc > 1) *params = argv[1];
  else napi_get_undefined(env, params);
  if (!statement || !statement->stmt) {
    napi_throw_error(env, "FINALIZED", "statement is finalized");
    return NULL;
  }
  return statement;
}

static napi_value all(napi_env env, napi_callback_info info) {
  napi_value params;
  Statement *statement = statement_arg(env, info, &params);
  if (!statement) return NULL;
  int rc = bind_all(env, statement, params);
  if (rc != SQLITE_OK) return throw_sqlite(env, statement->connection->db, rc, "bind");
  napi_value rows;
  CHECK(napi_create_array(env, &rows));
  uint32_t count = 0;
  int columns = sqlite3_column_count(statement->stmt);
  while ((rc = sqlite3_step(statement->stmt)) == SQLITE_ROW) {
    napi_value row;
    napi_create_object(env, &row);
    for (int c = 0; c < columns; c++) napi_set_named_property(env, row, sqlite3_column_name(statement->stmt, c), column_value(env, statement->stmt, c));
    napi_set_element(env, rows, count++, row);
  }
  if (rc != SQLITE_DONE) {
    napi_value error = throw_sqlite(env, statement->connection->db, rc, "step");
    sqlite3_reset(statement->stmt);
    return error;
  }
  sqlite3_reset(statement->stmt);
  return rows;
}

static napi_value run(napi_env env, napi_callback_info info) {
  napi_value params;
  Statement *statement = statement_arg(env, info, &params);
  if (!statement) return NULL;
  int rc = bind_all(env, statement, params);
  if (rc != SQLITE_OK) return throw_sqlite(env, statement->connection->db, rc, "bind");
  while ((rc = sqlite3_step(statement->stmt)) == SQLITE_ROW) {
  }
  if (rc != SQLITE_DONE) {
    napi_value error = throw_sqlite(env, statement->connection->db, rc, "step");
    sqlite3_reset(statement->stmt);
    return error;
  }
  sqlite3_reset(statement->stmt);
  napi_value result, changes, rowid;
  CHECK(napi_create_object(env, &result));
  napi_create_int64(env, sqlite3_changes64(statement->connection->db), &changes);
  napi_create_bigint_int64(env, sqlite3_last_insert_rowid(statement->connection->db), &rowid);
  napi_set_named_property(env, result, "changes", changes);
  napi_set_named_property(env, result, "lastInsertRowid", rowid);
  return result;
}

static napi_value finalize(napi_env env, napi_callback_info info) {
  napi_value params;
  Statement *statement = statement_arg(env, info, &params);
  if (!statement) return NULL;
  sqlite3_finalize(statement->stmt);
  statement->stmt = NULL;
  return NULL;
}

static napi_value version(napi_env env, napi_callback_info info) {
  napi_value value;
  CHECK(napi_create_string_utf8(env, sqlite3_libversion(), NAPI_AUTO_LENGTH, &value));
  return value;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
    {"openExisting", NULL, open_existing, NULL, NULL, NULL, napi_default, NULL},
    {"create", NULL, create, NULL, NULL, NULL, napi_default, NULL},
    {"close", NULL, close_connection, NULL, NULL, NULL, napi_default, NULL},
    {"prepare", NULL, prepare, NULL, NULL, NULL, napi_default, NULL},
    {"all", NULL, all, NULL, NULL, NULL, napi_default, NULL},
    {"run", NULL, run, NULL, NULL, NULL, napi_default, NULL},
    {"finalize", NULL, finalize, NULL, NULL, NULL, napi_default, NULL},
    {"version", NULL, version, NULL, NULL, NULL, napi_default, NULL},
  };
  napi_define_properties(env, exports, sizeof properties / sizeof *properties, properties);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
