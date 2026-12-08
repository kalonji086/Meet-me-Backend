jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));
jest.mock('../services/socket.service', () => ({
  broadcastSchool: jest.fn(),
  sendToUser: jest.fn(),
  sendToSchoolGroup: jest.fn(),
  revokeSchoolGroupMember: jest.fn(),
  revokeSchoolGroup: jest.fn()
}));

const { query } = require('../config/db');
const socketService = require('../services/socket.service');
const controller = require('./schoolCommunity.controller');

const schoolId = '11111111-1111-4111-8111-111111111111';
const staffId = '22222222-2222-4222-8222-222222222222';
const announcementId = '33333333-3333-4333-8333-333333333333';
const classId = '44444444-4444-4444-8444-444444444444';
const groupId = '66666666-6666-4666-8666-666666666666';
const promoterId = '55555555-5555-4555-8555-555555555555';
const regulationId = '88888888-8888-4888-8888-888888888888';

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

beforeEach(() => {
  jest.clearAllMocks();
  query.mockImplementation((sql) => {
    if (sql.includes('SELECT id, user_id FROM public.school_requests')) {
      return Promise.resolve({ rows: [{ id: schoolId, user_id: promoterId }] });
    }
    if (sql.includes('SELECT user_id FROM public.school_requests')) {
      return Promise.resolve({ rows: [{ user_id: promoterId }] });
    }
    if (sql.includes('SELECT g.id, g.school_id, g.class_id, g.name')) {
      return Promise.resolve({ rows: [{ id: groupId, school_id: schoolId, class_id: classId, name: '6e A' }] });
    }
    if (sql.includes('SELECT full_name FROM public.profiles')) {
      return Promise.resolve({ rows: [{ full_name: 'Promoteur' }] });
    }
    if (sql.includes('INSERT INTO public.school_group_messages')) {
      return Promise.resolve({ rows: [{
        id: '77777777-7777-4777-8777-777777777777',
        attachment_url: 'https://files.example/video.mp4',
        attachment_type: 'video'
      }] });
    }
    if (sql.includes('SELECT modules FROM public.school_staff_module_assignments')) {
      return Promise.resolve({ rows: [{ modules: ['announcements'] }] });
    }
    if (sql.includes('FROM public.school_announcements a')) {
      return Promise.resolve({ rows: [{ id: announcementId, title: 'Annonce', body: 'Information' }] });
    }
    if (sql.includes('FROM public.school_meetings m')) return Promise.resolve({ rows: [] });
    if (sql.includes('FROM public.school_regulations r')) return Promise.resolve({ rows: [] });
    if (sql.includes('SELECT id, name, level FROM public.school_classes')) {
      return Promise.resolve({ rows: [{ id: classId, name: '6e A', level: '6e' }] });
    }
    return Promise.resolve({ rows: [] });
  });
});

describe('school community visibility', () => {
  it('keeps announcements available to staff when class groups are not delegated', async () => {
    const res = response();

    await controller.getSchoolCommunity({
      schoolSession: {
        schoolSession: true,
        principalType: 'staff',
        principalId: staffId,
        schoolId,
        role: 'directeur'
      }
    }, res);

    expect(res.body.success).toBe(true);
    expect(res.body.data.groups).toEqual([]);
    expect(res.body.data.announcements).toEqual([
      { id: announcementId, title: 'Annonce', body: 'Information' }
    ]);
    expect(res.body.data.canManageAnnouncements).toBe(true);
    expect(res.body.data.canManageGroups).toBe(false);
    expect(res.body.data.classes).toEqual([{ id: classId, name: '6e A', level: '6e' }]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining(
      'ADD COLUMN IF NOT EXISTS is_published BOOLEAN NOT NULL DEFAULT TRUE'
    ));
    expect(query).toHaveBeenCalledWith(expect.stringContaining(
      'ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'
    ));
    expect(query).toHaveBeenCalledWith(expect.stringContaining(
      "ADD COLUMN IF NOT EXISTS body TEXT NOT NULL DEFAULT ''"
    ));
  });

  it('accepts video attachments in class group messages', async () => {
    const res = response();

    await controller.sendGroupMessage({
      userId: promoterId,
      params: { groupId },
      body: {
        attachmentUrl: 'https://files.example/video.mp4',
        attachmentName: 'video.mp4',
        attachmentType: 'video'
      }
    }, res);

    expect(res.body.success).toBe(true);
    expect(res.body.data.attachment_type).toBe('video');
  });

  it('denies group messages to a parent who is not an explicit member', async () => {
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT user_id FROM public.school_requests')) {
        return Promise.resolve({ rows: [{ user_id: promoterId }] });
      }
      if (sql.includes('SELECT g.id, g.school_id, g.class_id, g.name')) {
        return Promise.resolve({ rows: [{ id: groupId, school_id: schoolId, class_id: classId, name: '6e A' }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = response();

    await controller.getGroupMessages({
      schoolSession: {
        schoolSession: true,
        principalType: 'parent',
        principalId: staffId,
        schoolId,
        role: 'parent'
      },
      params: { groupId },
      query: {}
    }, res);

    expect(res.statusCode).toBe(403);
    expect(res.body.error).toMatch(/pas accessible/);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FROM public.school_communication_group_members'),
      [groupId, 'parent', staffId]
    );
  });

  it('revokes a removed member’s active group socket immediately', async () => {
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT id, user_id FROM public.school_requests')) {
        return Promise.resolve({ rows: [{ id: schoolId, user_id: promoterId }] });
      }
      if (sql.includes('DELETE FROM public.school_communication_group_members')) {
        return Promise.resolve({ rows: [{ group_id: groupId }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = response();

    await controller.removeSchoolGroupMember({
      userId: promoterId,
      params: { groupId, principalType: 'student', principalId: staffId }
    }, res);

    expect(res.body.success).toBe(true);
    expect(socketService.revokeSchoolGroupMember).toHaveBeenCalledWith(
      groupId, 'student', staffId, 'membership_removed'
    );
    expect(socketService.broadcastSchool).toHaveBeenCalledWith(
      schoolId,
      'school:content_updated',
      expect.objectContaining({ type: 'group_membership_updated', groupId })
    );
  });

  it('creates a private group for the promoter and broadcasts the change', async () => {
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT id, user_id FROM public.school_requests')) {
        return Promise.resolve({ rows: [{ id: schoolId, user_id: promoterId }] });
      }
      if (sql.includes('INSERT INTO public.school_communication_groups')) {
        return Promise.resolve({ rows: [{ id: groupId, class_id: null, name: 'Parents 6e A' }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = response();

    await controller.createSchoolGroup({
      userId: promoterId,
      body: { name: '  Parents 6e A  ' }
    }, res);

    expect(res.statusCode).toBe(201);
    expect(res.body.data).toMatchObject({ id: groupId, name: 'Parents 6e A', member_count: 0 });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('VALUES ($1, NULL, $2, TRUE)'),
      [schoolId, 'Parents 6e A']
    );
    expect(socketService.broadcastSchool).toHaveBeenCalledWith(
      schoolId,
      'school:content_updated',
      expect.objectContaining({ type: 'group_created', groupId })
    );
  });

  it('revokes all active group sockets when the promoter deletes a group', async () => {
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT id, user_id FROM public.school_requests')) {
        return Promise.resolve({ rows: [{ id: schoolId, user_id: promoterId }] });
      }
      if (sql.includes('WITH archived AS')) return Promise.resolve({ rows: [{ id: groupId }] });
      return Promise.resolve({ rows: [] });
    });
    const res = response();

    await controller.deleteSchoolGroup({ userId: promoterId, params: { groupId } }, res);

    expect(res.body.success).toBe(true);
    expect(socketService.revokeSchoolGroup).toHaveBeenCalledWith(groupId, 'group_deleted');
    expect(socketService.broadcastSchool).toHaveBeenCalledWith(
      schoolId,
      'school:content_updated',
      expect.objectContaining({ type: 'group_deleted', groupId })
    );
  });

  it('allows the promoter to delete a regulation and its read receipts', async () => {
    query.mockImplementation((sql) => {
      if (sql.includes('SELECT id, user_id FROM public.school_requests')) {
        return Promise.resolve({ rows: [{ id: schoolId, user_id: promoterId }] });
      }
      if (sql.includes('WITH deleted_regulation AS')) {
        return Promise.resolve({ rows: [{ id: regulationId }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = response();

    await controller.deleteRegulation({ userId: promoterId }, res);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM public.school_regulation_reads'),
      [schoolId]
    );
    expect(res.body).toEqual({ success: true });
    expect(socketService.broadcastSchool).toHaveBeenCalledWith(schoolId, 'school:content_updated', {
      type: 'regulation',
      id: regulationId,
      action: 'deleted'
    });
  });

  it('does not allow staff to delete a regulation', async () => {
    const res = response();

    await controller.deleteRegulation({
      schoolSession: {
        schoolSession: true,
        principalType: 'staff',
        principalId: staffId,
        schoolId,
        role: 'directeur'
      }
    }, res);

    expect(res.statusCode).toBe(403);
    expect(query).not.toHaveBeenCalledWith(
      expect.stringContaining('WITH deleted_regulation AS'),
      expect.anything()
    );
  });
});
