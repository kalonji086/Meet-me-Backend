jest.mock('../config/db', () => ({
  query: jest.fn(),
  pool: { connect: jest.fn() }
}));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));
jest.mock('../utils/schoolParentLinks', () => ({
  ensureSchoolParentLinks: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../utils/schoolParentAccountsSchema', () => ({
  ensureSchoolParentAccountStudentForeignKey: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../services/socket.service', () => ({}));

const { query, pool } = require('../config/db');
const { addStudent } = require('./school.controller');

const schoolId = '11111111-1111-4111-8111-111111111111';
const parentId = '22222222-2222-4222-8222-222222222222';
const firstStudentId = '33333333-3333-4333-8333-333333333333';
const school = { id: schoolId, school_name: 'École Exemple' };
const existingParent = {
  id: parentId,
  full_name: 'Parent Exemple',
  phone: '+243 812 345 678',
  email: 'parent@example.test',
  generated_code: 'PAR-EXISTING-CODE',
  is_active: true
};

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

const setupEnrollment = ({ parentExists }) => {
  query.mockResolvedValue({ rows: [school] });
  const client = {
    release: jest.fn(),
    query: jest.fn(async (sql, params) => {
      if (sql.includes('FROM public.school_parent_accounts')) {
        return { rows: parentExists ? [existingParent] : [] };
      }
      if (sql.includes('UPDATE public.school_parent_accounts')) {
        return { rows: [{ ...existingParent, full_name: 'Parent Exemple' }] };
      }
      if (sql.includes('INSERT INTO public.school_parent_accounts')) {
        return {
          rows: [{
            id: parentId,
            full_name: 'Parent Exemple',
            phone: params[3],
            email: params[5],
            generated_code: params[6],
            is_active: true
          }]
        };
      }
      if (sql.includes('INSERT INTO public.school_students')) {
        return { rows: [{ id: firstStudentId, access_code: params[7] }] };
      }
      return { rows: [] };
    })
  };
  pool.connect.mockResolvedValue(client);
  return client;
};

describe('school student parent account linking', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('creates one parent access code and links it to the enrolled student', async () => {
    const client = setupEnrollment({ parentExists: false });
    const res = response();

    await addStudent({
      schoolSession: { schoolId },
      body: {
        fullName: 'Élève Exemple',
        parentFullName: 'Parent Exemple',
        parentPhone: '+243 812 345 678',
        parentEmail: 'parent@example.test'
      }
    }, res);

    const parentInsert = client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO public.school_parent_accounts'));
    const childLink = client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO public.school_parent_students'));
    expect(parentInsert).toBeDefined();
    expect(parentInsert[1][4]).toBe('243812345678');
    expect(parentInsert[1][6]).toMatch(/^PAR-/);
    expect(childLink[1]).toEqual([schoolId, parentId, firstStudentId]);
    expect(res.statusCode).toBe(201);
    expect(res.body.parent).toMatchObject({
      id: parentId,
      generated_code: parentInsert[1][6],
      created: true
    });
  });

  it('reuses the existing parent code when the same normalized phone enrolls another child', async () => {
    const client = setupEnrollment({ parentExists: true });
    const res = response();

    await addStudent({
      schoolSession: { schoolId },
      body: {
        fullName: 'Deuxième élève',
        parentFullName: 'Parent Exemple',
        parentPhone: '243 812 345 678'
      }
    }, res);

    expect(client.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO public.school_parent_accounts'))).toBe(false);
    expect(client.query.mock.calls.find(([sql]) => sql.includes('UPDATE public.school_parent_accounts'))[1][3]).toBeNull();
    expect(client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO public.school_parent_students'))[1]).toEqual([
      schoolId, parentId, firstStudentId
    ]);
    expect(res.body.parent).toMatchObject({
      generated_code: existingParent.generated_code,
      created: false
    });
  });
});
