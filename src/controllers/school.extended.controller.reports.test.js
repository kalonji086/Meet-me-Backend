jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../utils/logger', () => ({}));
jest.mock('../middleware/error.middleware', () => ({ asyncHandler: (handler) => handler }));
jest.mock('../services/socket.service', () => ({}));
jest.mock('./school.controller', () => ({}));

const { query } = require('../config/db');
const { getSchoolReports } = require('./school.extended.controller');

const schoolId = 'c8307a17-b04d-4fed-95b4-9f125f08005f';

const createResponse = () => {
  const response = {
    status: jest.fn(() => response),
    json: jest.fn()
  };
  return response;
};

const createRequest = (reportType, startDate, endDate) => ({
  userId: '4c4fc61a-5969-45f2-8a08-11ced6e004fc',
  schoolSession: { schoolId, role: 'directeur' },
  query: { reportType, startDate, endDate }
});

describe('getSchoolReports date ranges', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('applies the selected range to academic performance and top performers', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: schoolId }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const response = createResponse();

    await getSchoolReports(createRequest('academic_performance', '2026-01-01', '2026-03-31'), response, jest.fn());

    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('e.evaluation_date >= $2::date'), [schoolId, '2026-01-01', '2026-03-31']);
    expect(query).toHaveBeenNthCalledWith(3, expect.stringContaining('e.evaluation_date <= $3::date'), [schoolId, '2026-01-01', '2026-03-31']);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, reportType: 'academic_performance' }));
  });

  it('applies the selected range to financial records and payments', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: schoolId }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const response = createResponse();

    await getSchoolReports(createRequest('financial_summary', '2026-01-01', '2026-03-31'), response, jest.fn());

    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('created_at >= $2::date'), [schoolId, '2026-01-01', '2026-03-31']);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('COALESCE(payment_date, created_at) < ($3::date + INTERVAL'), expect.any(Array));
    expect(query).toHaveBeenNthCalledWith(3, expect.stringContaining('COALESCE(p.payment_date, p.created_at) >= $2::date'), [schoolId, '2026-01-01', '2026-03-31']);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, reportType: 'financial_summary' }));
  });

  it('applies the selected range to attendance records', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: schoolId }] })
      .mockResolvedValueOnce({ rows: [] });
    const response = createResponse();

    await getSchoolReports(createRequest('attendance_summary', '2026-01-01', '2026-03-31'), response, jest.fn());

    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('date >= $2::date'), [schoolId, '2026-01-01', '2026-03-31']);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('date <= $3::date'), expect.any(Array));
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, reportType: 'attendance_summary' }));
  });

  it('rejects invalid date ranges before querying report data', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: schoolId }] });
    const response = createResponse();

    await getSchoolReports(createRequest('attendance_summary', '2026-02-31', '2026-03-31'), response, jest.fn());

    expect(query).toHaveBeenCalledTimes(1);
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
  });
});
