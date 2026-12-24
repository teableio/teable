import {
  classifyGoogleSheetImportError,
  GoogleSheetApiError,
  isOfficeFileError,
} from './google-sheet-api.client';

// Google's message when the Picker hands over an Excel file kept in Drive.
const officeMessage =
  'This operation is not supported for this document. The document must not be an Office file. Please use the Drive API to access this file.';

describe('isOfficeFileError', () => {
  it('recognizes the Sheets API refusal of an Excel file kept in Drive', () => {
    expect(isOfficeFileError(new GoogleSheetApiError(officeMessage, 400))).toBe(true);
  });

  it('ignores other Sheets API errors and non-API errors', () => {
    expect(
      isOfficeFileError(new GoogleSheetApiError('Request contains an invalid argument.', 400))
    ).toBe(false);
    expect(isOfficeFileError(new GoogleSheetApiError(officeMessage, 403))).toBe(false);
    expect(isOfficeFileError(new Error(officeMessage))).toBe(false);
  });
});

describe('classifyGoogleSheetImportError', () => {
  it('names the refusals a retry cannot fix', () => {
    expect(classifyGoogleSheetImportError(new GoogleSheetApiError('Forbidden', 403))).toBe(
      'spreadsheetNotAccessible'
    );
    expect(
      classifyGoogleSheetImportError(new GoogleSheetApiError('Not found', 404, 'apiKey'))
    ).toBe('spreadsheetNotAccessible');
    expect(classifyGoogleSheetImportError(new GoogleSheetApiError(officeMessage, 400))).toBe(
      'officeFile'
    );
  });

  it('leaves every other failure unclassified', () => {
    expect(classifyGoogleSheetImportError(new GoogleSheetApiError('Unauthorized', 401))).toBe(
      undefined
    );
    expect(classifyGoogleSheetImportError(new GoogleSheetApiError('Quota exceeded', 429))).toBe(
      undefined
    );
    expect(classifyGoogleSheetImportError(new Error('boom'))).toBe(undefined);
  });
});
