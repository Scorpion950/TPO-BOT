// Setup dummy environment variables for tests
process.env.TPO_EMAIL = 'test@example.com';
process.env.TPO_PASSWORD = 'password123';

const { parseTpoDateToIST } = require('../src/utils/dateParser');
const tpoClient = require('../src/clients/tpoClient');
const telegramClient = require('../src/clients/telegramClient');
const telegramOtpClient = require('../src/clients/telegramOtpClient');
const axios = require('axios');
const FormData = require('form-data');
const CryptoJS = require('crypto-js');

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

  describe('TPO Client MFA login', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      tpoClient._setCachedTokens(null);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('should submit the Telegram OTP to the login process and retain cookies', async () => {
      const requestOtp = jest.spyOn(telegramOtpClient, 'requestOtp').mockResolvedValue('123456');
      const makeChallenge = (salt) => ({
        algorithm: 'SHA-256',
        challenge: require('crypto').createHash('sha256').update(`${salt}0`).digest('hex'),
        salt,
        signature: `sig-${salt}`,
        maxnumber: 0
      });
      axios.get
        .mockResolvedValueOnce({ data: makeChallenge('initial_salt') })
        .mockResolvedValueOnce({ data: makeChallenge('mfa_salt') });
      axios.post
        .mockResolvedValueOnce({
          data: {
            msg: '200',
            enable_mfa_based_login: true,
            mfa_secret: true,
            mfa_verified: false
          },
          headers: { 'set-cookie': ['AWSALB=mock-alb; Path=/'] }
        })
        .mockResolvedValueOnce({
          data: {
            msg: '200',
            enable_mfa_based_login: true,
            mfa_secret: true,
            mfa_verified: true,
            uid: 'student@example.com',
            tenant: 'tenant'
          },
          headers: { 'set-cookie': ['EPS_TOKEN=mock-mfa-token; Path=/; HttpOnly'] }
        });

      const tokens = await tpoClient.loginAndGetTokens();

      expect(requestOtp).toHaveBeenCalledTimes(1);
      expect(axios.post).toHaveBeenCalledTimes(2);
      expect(axios.post.mock.calls[0][0]).toBe('https://tpoapi.vierp.in/login/process');
      expect(axios.post.mock.calls[1][0]).toBe('https://tpoapi.vierp.in/login/process');
      expect(axios.post.mock.calls[1][2].headers.Cookie).toBe('AWSALB=mock-alb');
      expect(axios.get).toHaveBeenCalledTimes(2);
      expect(axios.get.mock.calls[1][1].headers.Cookie).toBe('AWSALB=mock-alb');

      const key = CryptoJS.enc.Base64.parse('klKQSOngPDDh9deChl6l1q75fJzTnp+AHSUGorH4CBo=');
      const encryptedParams = axios.post.mock.calls[1][1].params;
      const loginPayload = JSON.parse(CryptoJS.AES.decrypt(
        encryptedParams,
        key,
        { mode: CryptoJS.mode.ECB, padding: CryptoJS.pad.Pkcs7 }
      ).toString(CryptoJS.enc.Utf8));

      expect(loginPayload.value).toBe('MFA');
      expect(loginPayload.selected_otp).toBe('123456');
      const mfaAltcha = JSON.parse(Buffer.from(loginPayload.altcha, 'base64').toString('utf8'));
      expect(mfaAltcha.salt).toBe('mfa_salt');
      expect(tokens.epsToken).toBe('mock-mfa-token');
      expect(tokens.cookieString).toBe('AWSALB=mock-alb; EPS_TOKEN=mock-mfa-token');
    });

    test('should keep requesting a fresh OTP until TPO accepts it', async () => {
      const requestOtp = jest.spyOn(telegramOtpClient, 'requestOtp')
        .mockResolvedValueOnce('111111')
        .mockResolvedValueOnce('333333')
        .mockResolvedValueOnce('444444')
        .mockResolvedValueOnce('222222');
      const notifyOtpUser = jest.spyOn(telegramOtpClient, 'notifyOtpUser').mockResolvedValue();
      const makeChallenge = (salt) => ({
        algorithm: 'SHA-256',
        challenge: require('crypto').createHash('sha256').update(`${salt}0`).digest('hex'),
        salt,
        signature: `sig-${salt}`,
        maxnumber: 0
      });
      axios.get
        .mockResolvedValueOnce({ data: makeChallenge('initial_salt') })
        .mockResolvedValueOnce({ data: makeChallenge('first_otp_salt') })
        .mockResolvedValueOnce({ data: makeChallenge('second_otp_salt') })
        .mockResolvedValueOnce({ data: makeChallenge('third_otp_salt') })
        .mockResolvedValueOnce({ data: makeChallenge('fourth_otp_salt') });
      axios.post
        .mockResolvedValueOnce({
          data: {
            msg: '200',
            enable_mfa_based_login: true,
            mfa_secret: true,
            mfa_verified: false
          },
          headers: { 'set-cookie': ['AWSALB=mock-alb; Path=/'] }
        })
        .mockRejectedValueOnce({
          response: {
            status: 400,
            data: {
              msg: 'Invalid OTP',
              mfa_verified: false
            },
            headers: {}
          }
        })
        .mockResolvedValueOnce({
          data: {
            msg: '200',
            mfa_verified: false
          },
          headers: {}
        })
        .mockResolvedValueOnce({
          data: {
            msg: '200',
            mfa_verified: false
          },
          headers: {}
        })
        .mockResolvedValueOnce({
          data: {
            msg: '200',
            enable_mfa_based_login: true,
            mfa_secret: true,
            mfa_verified: true,
            uid: 'student@example.com',
            tenant: 'tenant'
          },
          headers: { 'set-cookie': ['EPS_TOKEN=mock-mfa-token; Path=/; HttpOnly'] }
        });

      await expect(tpoClient.loginAndGetTokens()).resolves.toMatchObject({
        epsToken: 'mock-mfa-token'
      });

      expect(requestOtp.mock.calls).toEqual([[false], [true], [true], [true]]);
      expect(notifyOtpUser).not.toHaveBeenCalled();
      expect(axios.get).toHaveBeenCalledTimes(5);
    });
  });

  describe('Telegram OTP access control', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      jest.clearAllMocks();
      process.env = { ...originalEnv };
      process.env.TELEGRAM_BOT_TOKEN = 'mock-bot-token';
      process.env.TPO_OTP_TELEGRAM_USER_ID = '12345';
      process.env.TELEGRAM_CHAT_ID = 'chat-a, chat-b';
    });

    afterEach(() => {
      return telegramOtpClient.stopCommandListener();
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    test('should run a manual sync for /continue from the authorized private user only', async () => {
      let continueCalled;
      const manualSync = new Promise(resolve => {
        continueCalled = resolve;
      });
      const messages = [
        {
          update_id: 1,
          message: {
            message_id: 1,
            from: { id: 99999 },
            chat: { id: 99999, type: 'private' },
            text: '/continue'
          }
        },
        {
          update_id: 2,
          message: {
            message_id: 2,
            from: { id: 12345 },
            chat: { id: 12345, type: 'private' },
            text: '/continue'
          }
        }
      ];
      const onContinue = jest.fn(continueCalled);
      axios.post.mockImplementation(async (url, payload) => {
        if (url.endsWith('/getUpdates')) {
          if (payload.offset === -1) {
            return { data: { ok: true, result: [] } };
          }
          return {
            data: {
              ok: true,
              result: messages.splice(0, messages.length)
            }
          };
        }
        return { data: { ok: true, result: true } };
      });

      telegramOtpClient.startCommandListener(onContinue);
      await manualSync;
      await telegramOtpClient.stopCommandListener();

      expect(onContinue).toHaveBeenCalledTimes(1);
      expect(axios.post.mock.calls.filter(([url]) => url.endsWith('/sendMessage')).map(([, payload]) => payload)).toEqual([
        {
          chat_id: '12345',
          text: 'Starting a new TPO login and company check now.'
        }
      ]);
    });

    test('should accept only a six-digit code from the configured private user chat', async () => {
      axios.post.mockImplementation(async (url, payload) => {
        if (url.endsWith('/getUpdates')) {
          if (payload.offset === -1) {
            return { data: { ok: true, result: [] } };
          }

          return {
            data: {
              ok: true,
              result: [
                {
                  update_id: 1,
                  message: {
                    message_id: 1,
                    from: { id: 99999 },
                    chat: { id: 99999, type: 'private' },
                    text: '654321'
                  }
                },
                {
                  update_id: 2,
                  message: {
                    message_id: 2,
                    from: { id: 12345 },
                    chat: { id: 12345, type: 'private' },
                    text: 'not-a-code'
                  }
                },
                {
                  update_id: 3,
                  message: {
                    message_id: 3,
                    from: { id: 12345 },
                    chat: { id: 12345, type: 'private' },
                    text: '123456'
                  }
                }
              ]
            }
          };
        }

        return { data: { ok: true, result: true } };
      });

      await expect(telegramOtpClient.requestOtp()).resolves.toBe('123456');

      const sentMessages = axios.post.mock.calls
        .filter(([url]) => url.endsWith('/sendMessage'))
        .map(([, payload]) => payload);
      expect(sentMessages.map(message => message.chat_id)).toEqual(['12345', '12345']);
      expect(sentMessages[0].text).toBe(
        'Session expired or TPO sign-in is required. Enter the current 6-digit OTP here to start/resume the bot. Send /cancel to stop.'
      );
      expect(sentMessages.some(message => message.chat_id === 'chat-a' || message.chat_id === 'chat-b')).toBe(false);
      expect(sentMessages.every(message => !message.text.includes('123456'))).toBe(true);

      const deletedMessages = axios.post.mock.calls
        .filter(([url]) => url.endsWith('/deleteMessage'))
        .map(([, payload]) => payload.message_id);
      expect(deletedMessages).toEqual([2, 3]);
    });

    test('should clearly say the prior OTP was wrong when requesting a retry', async () => {
      axios.post.mockImplementation(async (url, payload) => {
        if (url.endsWith('/getUpdates')) {
          if (payload.offset === -1) {
            return { data: { ok: true, result: [] } };
          }

          return {
            data: {
              ok: true,
              result: [{
                update_id: 4,
                message: {
                  message_id: 4,
                  from: { id: 12345 },
                  chat: { id: 12345, type: 'private' },
                  text: '123456'
                }
              }]
            }
          };
        }

        return { data: { ok: true, result: true } };
      });

      await expect(telegramOtpClient.requestOtp(true)).resolves.toBe('123456');

      const retryPrompt = axios.post.mock.calls.find(([url]) => url.endsWith('/sendMessage'));
      expect(retryPrompt[1].text).toMatch(/Wrong OTP/i);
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

    test('should include company criteria, selection steps, job details, and AM/PM times', async () => {
      axios.post.mockResolvedValue({ data: { ok: true } });
      const company = {
        company: 'Onelab Ventures',
        placementtype: 'Regular',
        regStartdate: '26-May-2026',
        regStarttime: '10:00',
        regEnddate: '27-May-2026',
        regEndtime: '18:00'
      };
      const companyDetails = {
        companyoffering: {
          minPackage: 4,
          maxPackage: 6,
          minStipend: 15000,
          maxStipend: 15000,
          jobLocations: 'Pune',
          internshipType: 'Internship'
        },
        instructionlist: [
          { instr: '<p>Location: Baner, Pune (Hybrid)</p><p>Job Type: Full-Time Internship</p>' }
        ],
        companyCriteriaList: [
          { degree: 'Graduation', criteria: 8, program: 'All' }
        ],
        companySelectionProcedureList: [
          { roundNo: 1, roundDetails: 'Online Test', date: '26-May-2026', isfinal: false },
          { roundNo: 2, roundDetails: 'Personal Interview', date: '27-May-2026', isfinal: true }
        ]
      };

      const result = await telegramClient.sendTelegramNotification(company, null, companyDetails);

      expect(result).toBe(true);
      const message = axios.post.mock.calls[0][1].text;
      expect(message).toContain('Job Location:</b> Baner, Pune (Hybrid)');
      expect(message).toContain('Job Type:</b> Full-Time Internship');
      expect(message).toContain('Registration Starts:</b> 26-May-2026 10:00 AM');
      expect(message).toContain('Deadline (IST):</b> 27-May-2026 6:00 PM');
      expect(message).toContain('<b>Company Criteria:</b>');
      expect(message).toContain('Degree: Graduation | Criteria (percentage/CPI): 8 | Program: All');
      expect(message).toContain('<b>Company Selection Procedure:</b>');
      expect(message).toContain('1. Online Test | Date: 26-May-2026');
      expect(message).toContain('2. Personal Interview | Date: 27-May-2026 | Final round');
    });

    test('should show N/A for company details that are unavailable', async () => {
      axios.post.mockResolvedValue({ data: { ok: true } });

      const result = await telegramClient.sendTelegramNotification({ name: 'Test Corp' });

      expect(result).toBe(true);
      const message = axios.post.mock.calls[0][1].text;
      expect(message).toContain('Package:</b> N/A – N/A');
      expect(message).toContain('Stipend:</b> N/A – N/A');
      expect(message).toContain('Job Location:</b> N/A');
      expect(message).toContain('Job Type:</b> N/A');
      expect(message).toContain('Registration Starts:</b> N/A N/A');
      expect(message).toContain('Deadline (IST):</b> N/A N/A');
      expect(message).toContain('<b>Company Criteria:</b>\n  • N/A');
      expect(message).toContain('<b>Company Selection Procedure:</b>\n  • N/A');
      expect(message).toContain('<b>Instructions:</b>\n  • N/A');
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

    test('should attempt all configured recipients and report partial message delivery', async () => {
      process.env.TELEGRAM_CHAT_ID = 'mock-chat-id-1, mock-chat-id-2, mock-chat-id-3';
      axios.post
        .mockRejectedValueOnce(new Error('chat unavailable'))
        .mockResolvedValueOnce({ data: { ok: true } })
        .mockResolvedValueOnce({ data: { ok: true } });
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      const result = await telegramClient.sendTelegramNotification({ name: 'Test Corp' });

      expect(result).toBe(false);
      expect(axios.post).toHaveBeenCalledTimes(3);
      expect(axios.post.mock.calls.map(([url, payload]) => payload.chat_id)).toEqual([
        'mock-chat-id-1',
        'mock-chat-id-2',
        'mock-chat-id-3'
      ]);
      errorSpy.mockRestore();
    });
  });
});
