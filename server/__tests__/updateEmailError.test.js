import { describe, it, expect } from 'vitest';
import { updateEmailErrorResponse } from '../updateEmailError.js';

describe('updateEmailErrorResponse', () => {
  it('returns a clear 409 when the email already belongs to another account', () => {
    expect(
      updateEmailErrorResponse({ code: 'email_exists', status: 422, message: 'Error updating user' })
    ).toEqual({
      status: 409,
      error: 'Ese correo ya está en uso por otra cuenta.',
    });
  });

  it('detects the legacy "already registered" message without a code', () => {
    expect(
      updateEmailErrorResponse({ message: 'A user with this email address has already been registered' }).status
    ).toBe(409);
  });

  it('keeps the previous 400 + raw message for any other error', () => {
    expect(updateEmailErrorResponse({ code: 'user_not_found', message: 'User not found' })).toEqual({
      status: 400,
      error: 'User not found',
    });
  });
});
