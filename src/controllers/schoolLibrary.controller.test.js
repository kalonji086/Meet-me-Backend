jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));

const { query } = require('../config/db');
const controller = require('./schoolLibrary.controller');

const schoolId = '11111111-1111-4111-8111-111111111111';
const studentId = '22222222-2222-4222-8222-222222222222';
const parentId = '33333333-3333-4333-8333-333333333333';

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

beforeEach(() => {
  jest.clearAllMocks();
  query.mockResolvedValue({ rows: [] });
});

describe('school library access', () => {
  it('does not expose the catalogue while a student request is pending', async () => {
    query.mockImplementation((sql) => Promise.resolve({
      rows: sql.includes('SELECT status, requested_at')
        ? [{ status: 'pending', requested_at: '2026-12-01T10:00:00Z' }]
        : []
    }));
    const res = response();

    await controller.getMyLibrary({
      schoolSession: {
        schoolSession: true,
        principalType: 'student',
        principalId: studentId,
        schoolId,
        role: 'eleve'
      }
    }, res);

    expect(res.body).toEqual({
      success: true,
      data: { accessGranted: false, requestStatus: 'pending', books: [] }
    });
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('FROM public.school_library_books'), expect.anything());
  });

  it('does not allow a parent to request library access for a child', async () => {
    const res = response();

    await controller.requestLibraryAccess({
      schoolSession: {
        schoolSession: true,
        principalType: 'parent',
        principalId: parentId,
        schoolId,
        role: 'parent'
      }
    }, res);

    expect(res.statusCode).toBe(403);
    expect(res.body.error).toMatch(/ne peut pas demander/i);
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO public.school_library_access_requests'), expect.anything());
  });
});
