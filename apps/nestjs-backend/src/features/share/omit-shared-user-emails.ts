import { IdPrefix } from '@teable/core';
import { isPlainObject } from 'lodash';

// Records, lookups, history and realtime operations all carry the same user objects.
// Copy only changed paths: a cached value or operation can also go to a regular member.
export const omitSharedUserEmails = <T>(value: T): T => project(value) as T;

const projectArray = (value: unknown[]) => {
  let result: unknown[] | undefined;
  for (let i = 0; i < value.length; i++) {
    const item = project(value[i]);
    if (item !== value[i]) {
      result ??= value.slice();
      result[i] = item;
    }
  }
  return result ?? value;
};

const isMemberWithEmail = (object: Record<string, unknown>): boolean => {
  if (typeof object.email !== 'string') return false;
  if (typeof object.userId === 'string' && object.userId.startsWith(IdPrefix.User)) return true;
  return (
    typeof object.id === 'string' &&
    object.id.startsWith(IdPrefix.User) &&
    (Boolean(object.email) || 'title' in object)
  );
};

const project = (value: unknown, fieldMap = false): unknown => {
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return projectArray(value);
  if (!isPlainObject(value)) return value;

  const object = value as Record<string, unknown>;
  let result: Record<string, unknown> | undefined;
  // In name-keyed records, columns named "id" and "email" are ordinary data.
  // The collaborator picker already returns an empty string by contract.
  if (!fieldMap && isMemberWithEmail(object)) {
    result = { ...object };
    delete result.email;
  }
  for (const key of Object.keys(object)) {
    const child = object[key];
    if (child == null || typeof child !== 'object') continue;
    const projected = project(child, key === 'fields' && !fieldMap);
    if (projected !== child) {
      result ??= { ...object };
      result[key] = projected;
    }
  }
  return result ?? value;
};
