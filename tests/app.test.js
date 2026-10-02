// Setup dummy environment variables for tests
process.env.TPO_EMAIL = 'test@example.com';
process.env.TPO_PASSWORD = 'password123';

const { parseTpoDateToIST } = require('../src/utils/dateParser');
const tpoClient = require('../src/clients/tpoClient');
const telegramClient = require('../src/clients/telegramClient');
const axios = require('axios');
const FormData = require('form-data');

// Mock axios
jest.mock('axios');
axios.get = jest.fn().mockResolvedValue({ data: '<title>TPO</title>' });

describe('TPO Telegram Bot Unit Tests', () => {

  describe('Date Parser (parseTpoDateToIST)', () => {
    test('should parse TPO date "26-May-2026" and time "15:00" correctly as IST', () => {
      const date = parseTpoDateToIST('26-May-2026', '15:00');
      
      // 15:00 IST is 09:30 UTC
      expect(date.getUTCFullYear()).toBe(2026);
      expect(date.getUTCMonth()).toBe(4); // May (0-indexed)
      expect(date.getUTCDate()).toBe(26);
      expect(date.getUTCHours()).toBe(9);
      expect(date.getUTCMinutes()).toBe(30);
    });

    test('should pad single digit days and hours correctly', () => {
      const date = parseTpoDateToIST('5-Jan-2026', '9:05');
      
      // 09:05 IST is 03:35 UTC
      expect(date.getUTCFullYear()).toBe(2026);
      expect(date.getUTCMonth()).toBe(0); // Jan (0-indexed)
      expect(date.getUTCDate()).toBe(5);
      expect(date.getUTCHours()).toBe(3);
      expect(date.getUTCMinutes()).toBe(35);
    });

    test('should throw error for invalid date format', () => {
      expect(() => {
        parseTpoDateToIST('invalid-date', '12:00');
      }).toThrow();
    });

    test('should throw error for invalid month name', () => {
      expect(() => {
        parseTpoDateToIST('12-XYZ-2026', '12:00');
      }).toThrow();
    });
  });

  describe('TPO Client 401 Refresh and Retry Flow', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      tpoClient._setCachedTokens({
        epsToken: 'mock-old-token',
        epsUid: 'mock-old-uid',
        epsTenant: 'mock-old-tenant',
        cookieString: 'EPS_TOKEN=mock-old-token; AWSALB=mock'
      });
    });

    test('should fetch companies successfully on first attempt if tokens are valid', async () => {
      const mockCompanyList = [{ id: 1, Company_name: 'Google' }];
      axios.post.mockResolvedValueOnce({
        data: { company_list: mockCompanyList },
        headers: { 'content-type': 'application/json' }
      });

      const companies = await tpoClient.fetchCompanies();
      expect(companies).toEqual(mockCompanyList);
      expect(axios.post).toHaveBeenCalledTimes(1);
      expect(axios.post.mock.calls[0][2].headers['Cookie']).toBe('EPS_TOKEN=mock-old-token; AWSALB=mock');
    });

    test('should trigger login refresh on 401 and retry successfully', async () => {
      const mockCompanyList = [{ id: 2, Company_name: 'DeepMind' }];
      
      // First POST call returns 401 Unauthorized
      const unauthorizedError = {
        response: { status: 401 }
      };
      axios.post.mockRejectedValueOnce(unauthorizedError);

      // Mock the ALTCHA challenge GET request
      axios.get.mockResolvedValueOnce({
        data: { algorithm: 'SHA-256', challenge: require('crypto').createHash('sha256').update('test_salt_42').digest('hex'), salt: 'test_salt_', signature: 'mock-sig', maxnumber: 100 }
      });
      
      // Second POST call (HTTP login) returns fresh tokens with Set-Cookie
      axios.post.mockResolvedValueOnce({
        data: { msg: '200', uid: 'test@example.com', tenant: 'tenant' },
        headers: { 'set-cookie': ['EPS_TOKEN=mock-fresh-token; Path=/; HttpOnly', 'AWSALB=mock-alb; Path=/'] }
      });

      // Third POST call (retried request) succeeds
      axios.post.mockResolvedValueOnce({
        data: { company_list: mockCompanyList },
        headers: { 'content-type': 'application/json' }
      });

      const companies = await tpoClient.fetchCompanies();
      
      expect(companies).toEqual(mockCompanyList);
      expect(axios.post).toHaveBeenCalledTimes(3);
      
      // Verify first call used old cookie
      expect(axios.post.mock.calls[0][2].headers['Cookie']).toBe('EPS_TOKEN=mock-old-token; AWSALB=mock');
      
      // Verify third call used refreshed cookie
      expect(axios.post.mock.calls[2][2].headers['Cookie']).toBe('EPS_TOKEN=mock-fresh-token; AWSALB=mock-alb');
    });
  });

  describe('TPO Client fetchCompanyDetails', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      tpoClient._setCachedTokens({
        epsToken: 'mock-valid-token',
        epsUid: 'mock-valid-uid',
        epsTenant: 'mock-valid-tenant',
        cookieString: 'EPS_TOKEN=mock-valid-token'
      });
    });

    test('should fetch company details successfully', async () => {
      const mockDetails = {
        companyoffering: { offeringId: 5354, minPackage: 12, maxPackage: 15 },
        instructionlist: [{ instr: '<p>Round 1: Online Assessment</p>' }]
      };
      axios.post.mockResolvedValueOnce({ data: mockDetails });

      const details = await tpoClient.fetchCompanyDetails(5354);
      expect(details).toEqual(mockDetails);
      expect(axios.post).toHaveBeenCalledTimes(1);
      expect(axios.post.mock.calls[0][1]).toEqual({ offering: 5354 });
    });

    test('should refresh tokens on 401 and retry fetching details', async () => {
      const mockDetails = { companyoffering: { offeringId: 5354 } };
      
      axios.post.mockRejectedValueOnce({ response: { status: 401 } });
      axios.get.mockResolvedValueOnce({
        data: { algorithm: 'SHA-256', challenge: require('crypto').createHash('sha256').update('test_salt_42').digest('hex'), salt: 'test_salt_', signature: 'mock-sig', maxnumber: 100 }
      });
      axios.post.mockResolvedValueOnce({
        data: { msg: '200', uid: 'test@example.com', tenant: 'tenant' },
        headers: { 'set-cookie': ['EPS_TOKEN=mock-fresh-token; Path=/; HttpOnly', 'AWSALB=mock-alb; Path=/'] }
      });
      axios.post.mockResolvedValueOnce({ data: mockDetails });

      const details = await tpoClient.fetchCompanyDetails(5354);
      expect(details).toEqual(mockDetails);
      expect(axios.post).toHaveBeenCalledTimes(3);
      expect(axios.post.mock.calls[2][2].headers['Cookie']).toBe('EPS_TOKEN=mock-fresh-token; AWSALB=mock-alb');
    });
  });

  describe('TPO Client fetchCompanyAttachments', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      tpoClient._setCachedTokens({
        epsToken: 'mock-valid-token',
        epsUid: 'mock-valid-uid',
        epsTenant: 'mock-valid-tenant',
        cookieString: 'EPS_TOKEN=mock-valid-token'
      });
    });

    test('should fetch company attachments successfully', async () => {
      const mockResult = {
        companyOfferingAttachmentList: [
          { filename: 'JD_Software_Engineer.pdf', fileUrl: 'https://cdn.example.com/jd.pdf' }
        ]
      };
      axios.post.mockResolvedValueOnce({ data: mockResult });

      const result = await tpoClient.fetchCompanyAttachments(5354);
      expect(result).toEqual(mockResult);
      expect(axios.post).toHaveBeenCalledTimes(1);
      expect(axios.post.mock.calls[0][1]).toEqual({ offering: 5354 });
    });

    test('should refresh tokens on 401 and retry fetching attachments', async () => {
      const mockResult = { companyOfferingAttachmentList: [] };
      
      axios.post.mockRejectedValueOnce({ response: { status: 401 } });
      axios.get.mockResolvedValueOnce({
        data: { algorithm: 'SHA-256', challenge: require('crypto').createHash('sha256').update('test_salt_42').digest('hex'), salt: 'test_salt_', signature: 'mock-sig', maxnumber: 100 }
      });
      axios.post.mockResolvedValueOnce({
        data: { msg: '200', uid: 'test@example.com', tenant: 'tenant' },
        headers: { 'set-cookie': ['EPS_TOKEN=mock-fresh-token; Path=/; HttpOnly', 'AWSALB=mock-alb; Path=/'] }
      });
      axios.post.mockResolvedValueOnce({ data: mockResult });

      const result = await tpoClient.fetchCompanyAttachments(5354);
      expect(result).toEqual(mockResult);
      expect(axios.post).toHaveBeenCalledTimes(3);
      expect(axios.post.mock.calls[2][2].headers['Cookie']).toBe('EPS_TOKEN=mock-fresh-token; AWSALB=mock-alb');
    });
  });

  describe('Telegram Client Notification', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      jest.clearAllMocks();
      process.env = { ...originalEnv };
      process.env.TELEGRAM_BOT_TOKEN = 'mock-bot-token';
      process.env.TELEGRAM_CHAT_ID = 'mock-chat-id';
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    test('should return false if missing environment variables', async () => {
      delete process.env.TELEGRAM_BOT_TOKEN;
      expect(telegramClient.isConfigured()).toBe(false);
      const result = await telegramClient.sendTelegramNotification({ name: 'Test' });
      expect(result).toBe(false);
    });

    test('should send text message and attachments successfully', async () => {
      expect(telegramClient.isConfigured()).toBe(true);

      axios.post.mockResolvedValue({ data: { ok: true } });
      axios.get.mockResolvedValue({ data: Buffer.from('mock pdf content') });

      const mockCompany = {
        name: 'Test Corp',
        placementtype: 'Dream',
        regStartdate: '26-May-2026',
        regStarttime: '10:00',
        regEnddate: '27-May-2026',
        regEndtime: '18:00'
      };

      const mockAttachments = {
        companyOfferingAttachmentList: [
          { filename: 'JD1.pdf', fileUrl: 'https://s3.amazonaws.com/JD1.pdf' }
        ]
      };

      const result = await telegramClient.sendTelegramNotification(mockCompany, mockAttachments);
      expect(result).toBe(true);
      expect(axios.post).toHaveBeenCalledTimes(2);
      
      // Verify text message endpoint and content
      expect(axios.post.mock.calls[0][0]).toBe('https://api.telegram.org/botmock-bot-token/sendMessage');
      expect(axios.post.mock.calls[0][1].chat_id).toBe('mock-chat-id');
      expect(axios.post.mock.calls[0][1].text).toContain('Test Corp');
      expect(axios.post.mock.calls[0][1].text).toContain('Dream');
      
      // Verify document endpoint and FormData payload
      expect(axios.post.mock.calls[1][0]).toBe('https://api.telegram.org/botmock-bot-token/sendDocument');
      expect(axios.post.mock.calls[1][1]).toBeInstanceOf(FormData);
    });

    test('should send text message and attachments successfully to multiple chat IDs', async () => {
      process.env.TELEGRAM_CHAT_ID = 'mock-chat-id-1, mock-chat-id-2';
      expect(telegramClient.isConfigured()).toBe(true);

      axios.post.mockResolvedValue({ data: { ok: true } });
      axios.get.mockResolvedValue({ data: Buffer.from('mock pdf content') });

      const mockCompany = {
        name: 'Test Corp',
        placementtype: 'Dream',
        regStartdate: '26-May-2026',
        regStarttime: '10:00',
        regEnddate: '27-May-2026',
        regEndtime: '18:00'
      };

      const mockAttachments = {
        companyOfferingAttachmentList: [
          { filename: 'JD1.pdf', fileUrl: 'https://s3.amazonaws.com/JD1.pdf' }
        ]
      };

      const result = await telegramClient.sendTelegramNotification(mockCompany, mockAttachments);
      expect(result).toBe(true);
      // 2 chat IDs * (1 text message + 1 attachment) = 4 total calls
      expect(axios.post).toHaveBeenCalledTimes(4);
      
      // Verify chat ID 1 calls
      expect(axios.post.mock.calls[0][0]).toBe('https://api.telegram.org/botmock-bot-token/sendMessage');
      expect(axios.post.mock.calls[0][1].chat_id).toBe('mock-chat-id-1');
      expect(axios.post.mock.calls[1][0]).toBe('https://api.telegram.org/botmock-bot-token/sendDocument');
      expect(axios.post.mock.calls[1][1]).toBeInstanceOf(FormData);
      
      // Verify chat ID 2 calls
      expect(axios.post.mock.calls[2][0]).toBe('https://api.telegram.org/botmock-bot-token/sendMessage');
      expect(axios.post.mock.calls[2][1].chat_id).toBe('mock-chat-id-2');
      expect(axios.post.mock.calls[3][0]).toBe('https://api.telegram.org/botmock-bot-token/sendDocument');
      expect(axios.post.mock.calls[3][1]).toBeInstanceOf(FormData);
    });
  });
});
