import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import cookie from '@fastify/cookie';
import type { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { MAX_CONTRACT_SIZE, MAX_VIDEO_SIZE } from './config.js';
import { AuthService, SESSION_COOKIE } from './auth/auth-service.js';
import { UserRepository } from './auth/user-repository.js';
import { AuditLogRepository } from './db/audit-repository.js';
import { registerAuditLog } from './audit/audit-log.js';
import { registerAuditRoutes } from './routes/audit.js';
import { registerAttachmentRoutes } from './routes/attachments.js';
import { createRepositories, type DatabaseRepositories } from './db/repositories.js';
import { FileStore } from './files/file-store.js';
import { BackupService } from './backup/backup-service.js';
import { AutoBackupService } from './backup/auto-backup-service.js';
import { DocumentAssetManager } from './documents/document-assets.js';
import { QuotationRepository } from './db/quotation-repository.js';
import { SalesDocumentRepository } from './db/sales-document-repository.js';
import { DocumentVersionRepository } from './db/document-version-repository.js';
import { DocumentVersionService } from './services/document-version-service.js';
import { SettingsRepository } from './db/settings-repository.js';
import { CatalogRepository } from './db/catalog-repository.js';
import { SupplierCatalogRepository } from './db/supplier-catalog-repository.js';
import { registerSupplierCatalogRoutes } from './routes/supplier-catalogs.js';
import { LibraryRepository } from './db/library-repository.js';
import { registerLibraryRoutes } from './routes/library.js';
import { PricePlanRepository } from './db/price-plan-repository.js';
import { CatalogService } from './services/catalog-service.js';
import { registerCatalogRoutes } from './routes/catalogs.js';
import { registerPublicCatalogRoutes } from './routes/public-catalog.js';
import { ApiError, sendFailure } from './routes/api-response.js';
import { AUTH_PUBLIC_PATHS, registerAuthRoutes } from './routes/auth.js';
import { registerThumbnailRoutes } from './routes/thumbnails.js';
import { ThumbnailService } from './files/thumbnail-service.js';
import { registerCustomerProductRoutes } from './routes/customer-products.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerDiagnosticRoutes } from './routes/diagnostics.js';
import { registerProductRoutes } from './routes/products.js';
import { registerOrderRoutes, registerPaymentProofDeleteRoute } from './routes/orders.js';
import { CustomerRepository } from './db/customer-repository.js';
import { CustomerProductRepository } from './db/customer-product-repository.js';
import { registerLabelRoutes } from './routes/labels.js';
import { registerShippingRoutes } from './routes/shipping.js';
import { registerReconciliationRoutes } from './routes/reconciliation.js';
import { registerBackupRoutes } from './routes/backups.js';
import { registerDocumentCustomerRoutes } from './routes/document-customers.js';
import { registerQuotationRoutes } from './routes/quotations.js';
import { registerSalesDocumentRoutes } from './routes/sales-documents.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerCustomerRoutes } from './routes/customers.js';
import { registerFinanceRoutes } from './routes/finance.js';
import { registerOtherExpenseRoutes } from './routes/other-expenses.js';
import { OtherExpenseRepository } from './db/other-expense-repository.js';
import { OtherExpenseService } from './services/other-expense-service.js';
import { registerCompanyRoutes } from './routes/companies.js';
import { CompanyRepository } from './db/company-repository.js';
import { registerStockRoutes } from './routes/stock.js';
import { StockRepository } from './db/stock-repository.js';
import { StockConfirmationRepository } from './db/stock-confirmation-repository.js';
import { StockPreparationService } from './services/stock-service.js';
import { FinanceService } from './services/finance-service.js';
import { OrderService } from './services/order-service.js';
import { DocumentCustomerService } from './services/document-customer-service.js';
import { QuotationService } from './services/quotation-service.js';
import { SalesDocumentService } from './services/sales-document-service.js';
import { SettingsService } from './services/settings-service.js';
import { VideoTranscodeQueue } from './videos/video-transcode-queue.js';
import { CustomerService } from './services/customer-service.js';
import { CustomerProductService } from './services/customer-product-service.js';
import { QuotationCustomerProductSyncService } from './services/quotation-customer-product-sync-service.js';
import { Platform1688SyncService } from './services/1688-sync-service.js';
import { registerPlatform1688Routes } from './routes/1688.js';
import { OrderTagRepository } from './db/order-tag-repository.js';
import { registerOrderTagRoutes } from './routes/order-tags.js';

export interface AppOptions {
  database: DatabaseSync;
  repositories?: DatabaseRepositories;
  fileStore?: FileStore;
  databasePath?: string;
  dataDirectory?: string;
  filesDirectory?: string;
  backupsDirectory?: string;
  clientDirectory?: string;
  logger?: boolean;
  /** 反向代理（如 Caddy）部署时置 true，使 Cookie 的 secure 属性跟随 X-Forwarded-Proto。 */
  trustProxy?: boolean;
}

export async function createApp(options: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false, trustProxy: options.trustProxy ?? false });
  const repositories = options.repositories ?? createRepositories(options.database);
  const authService = new AuthService(new UserRepository(options.database));
  const auditLogRepository = new AuditLogRepository(options.database);

  await app.register(cookie);

  // 鉴权门：/api/* 与 /files/* 需要有效会话；静态资源与健康检查保持公开，
  // 登录页本身也依赖静态资源才能渲染。
  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?')[0];
    const isApi = pathname.startsWith('/api/');
    const isFiles = pathname.startsWith('/files/');
    if (!isApi && !isFiles) return;
    if (isApi && AUTH_PUBLIC_PATHS.has(pathname)) return;
    // 本机地址同步小助手专用通道：只放行收件信息查询/回填接口，且必须携带正确令牌
    if (isApi && (pathname === '/api/orders/batch-recipient-info' || pathname === '/api/orders/recipient-pending')) {
      const agentToken = String(request.headers['x-recipient-agent-token'] ?? '').trim();
      if (agentToken && agentToken === settingsRepository.getOrCreateRecipientAgentToken()) {
        (request as unknown as { agentChannel?: boolean }).agentChannel = true;
        return;
      }
    }
    const user = authService.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!user) {
      return reply.status(401).send({
        ok: false,
        error: { code: 'AUTH_REQUIRED', message: '请先登录' },
      });
    }
    request.user = user;
  });

  // 审计钩子必须注册在业务路由之前，才能覆盖账号管理等早注册的接口。
  registerAuditLog(app, auditLogRepository);
  await registerAuthRoutes(app, { service: authService });
  await registerAuditRoutes(app, { repository: auditLogRepository });
  await registerAttachmentRoutes(app, { database: options.database });

  await app.register(multipart, {
    limits: {
      files: 50,
      fields: 12,
      parts: 80,
      // 全局按最大的视频放开；图片/合同/附件各自的路由会再按自己的上限卡（见 multipart-limits）。
      fileSize: MAX_VIDEO_SIZE,
    },
  });

  if (options.clientDirectory) {
    if (options.filesDirectory) {
      await app.register(fastifyStatic, {
        root: resolve(options.filesDirectory),
        prefix: '/files/',
        decorateReply: false,
        // 附件文件名是 UUID、内容不会变：允许浏览器长期缓存，避免每次重传原图。
        setHeaders: (response) => {
          response.setHeader('Cache-Control', 'private, max-age=2592000, immutable');
        },
      });
    }
    await app.register(fastifyStatic, {
      root: resolve(options.clientDirectory),
      prefix: '/',
      setHeaders: (response, filePath) => {
        // 带 hash 的构建产物可长期缓存；index.html / sw.js / manifest 必须每次校验。
        if (/[.-][0-9a-zA-Z_-]{8,}\.(?:js|css|woff2?|png|svg|webp)$/.test(filePath)) {
          response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          response.setHeader('Cache-Control', 'no-cache');
        }
      },
    });
  }

  // 缩略图服务同时供列表接口与产品图册使用，图册要把主图内联成 data URL。
  const thumbnailService = options.fileStore && options.dataDirectory
    ? new ThumbnailService(options.fileStore, join(resolve(options.dataDirectory), 'thumbnails'))
    : undefined;
  if (thumbnailService) {
    await registerThumbnailRoutes(app, { service: thumbnailService });
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) return sendFailure(reply, error);
    const code = (error as { code?: string }).code;
    if (code === 'FST_REQ_FILE_TOO_LARGE') {
      return sendFailure(reply, new ApiError(413, 'FILE_TOO_LARGE', '文件不能超过 20MB'));
    }
    if (code === 'FST_FILES_LIMIT') {
      return sendFailure(reply, new ApiError(413, 'FILES_LIMIT', '一次最多上传 50 张图片'));
    }
    if (code === 'FST_FIELDS_LIMIT') {
      return sendFailure(reply, new ApiError(413, 'FIELDS_LIMIT', '表单字段数量超出限制'));
    }
    if (code === 'FST_PARTS_LIMIT') {
      return sendFailure(reply, new ApiError(413, 'PARTS_LIMIT', '表单内容数量超出限制'));
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode === 413) {
      return sendFailure(reply, new ApiError(413, 'FILE_TOO_LARGE', '文件不能超过 20MB'));
    }
    // 未映射的异常必须留痕，否则线上只剩一句“服务器处理请求失败”无从排查。
    app.log.error(error);
    return sendFailure(reply, new ApiError(500, 'INTERNAL_ERROR', '服务器处理请求失败'));
  });

  await registerHealthRoutes(app);
  await registerDiagnosticRoutes(app);
  const settingsRepository = new SettingsRepository(options.database);
  const catalogRepository = new CatalogRepository(options.database);
  const pricePlanRepository = new PricePlanRepository(options.database);
  // 视频压缩队列：只在配了文件存储（生产/Docker）时启用，本地缺 ffmpeg 也不影响上传。
  const videoTranscodeQueue = options.fileStore ? new VideoTranscodeQueue(repositories, options.fileStore) : undefined;
  videoTranscodeQueue?.start();
  await registerProductRoutes(app, { repositories, fileStore: options.fileStore, thumbnailService, settingsRepository, pricePlanRepository, videoTranscodeQueue });
  const catalogService = new CatalogService(catalogRepository, {
    listProductRows: () => repositories.listProducts(),
    settingsRepository,
  });
  await registerCatalogRoutes(app, { service: catalogService });
  await registerPublicCatalogRoutes(app, { service: catalogService, thumbnailService, fileStore: options.fileStore });
  await registerSupplierCatalogRoutes(app, {
    repository: new SupplierCatalogRepository(options.database),
    fileStore: options.fileStore,
  });
  await registerLibraryRoutes(app, {
    repository: new LibraryRepository(options.database),
    fileStore: options.fileStore,
  });
  const customerRepository = new CustomerRepository(options.database);
  const customerProductRepository = new CustomerProductRepository(options.database);
  await registerCustomerProductRoutes(app, {
    service: new CustomerProductService(
      customerProductRepository,
      customerRepository,
      (systemProductId) => Boolean(repositories.getProduct(systemProductId)),
      settingsRepository,
    ),
    fileStore: options.fileStore,
  });
  await registerCustomerRoutes(app, {
    service: new CustomerService(customerRepository),
  });
  const companyRepository = new CompanyRepository(options.database);
  // 1688 对接服务：订单只读同步 + 显式改价/发货回传；先于订单/发货路由构造，便于注入发货回传回调。
  const platform1688SyncService = new Platform1688SyncService({
    database: options.database,
    repositories,
    settingsRepository,
    fileStore: options.fileStore,
    // 隔离预览演练改价：只记账不调平台写接口，避免点检时改掉真实店铺价格。
    priceDryRun: process.env.WORKBENCH_1688_PRICE_DRY_RUN === '1',
  });
  const orderOptions = {
    repositories,
    customerRepository,
    customerProductRepository,
    companyRepository,
    fileStore: options.fileStore,
    settingsRepository,
  };
  const orderService = new OrderService(orderOptions);
  await registerOrderRoutes(app, {
    ...orderOptions,
    service: orderService,
    onOrderShipped: async (orderId) => {
      await platform1688SyncService.pushOrderShipment(orderId);
    },
  });
  await registerPaymentProofDeleteRoute(app, orderOptions);
  platform1688SyncService.start();
  app.addHook('onClose', async () => platform1688SyncService.stop());
  await registerPlatform1688Routes(app, { service: platform1688SyncService, settingsRepository });
  await registerOrderTagRoutes(app, { tagRepository: new OrderTagRepository(options.database) });
  await registerFinanceRoutes(app, {
    service: new FinanceService({ database: options.database, fileStore: options.fileStore }),
    fileStore: options.fileStore,
    repositories,
  });
  await registerOtherExpenseRoutes(app, {
    service: new OtherExpenseService({ repository: new OtherExpenseRepository(options.database), fileStore: options.fileStore }),
  });
  await registerCompanyRoutes(app, { repository: companyRepository, fileStore: options.fileStore });
  await registerReconciliationRoutes(app, { repositories, settingsRepository, fileStore: options.fileStore });
  await registerLabelRoutes(app, { repositories });
  await registerShippingRoutes(app, {
    repositories,
    settingsRepository,
    fileStore: options.fileStore,
    pushPlatformShipment: (orderId) => platform1688SyncService.pushOrderShipment(orderId),
  });
  await registerStockRoutes(app, {
    service: new StockPreparationService(new StockRepository(options.database), {
      confirmations: new StockConfirmationRepository(options.database),
      advanceOrder: (orderId) => { orderService.transition(orderId, 'pending_packing', 'manual'); },
      orderNumber: (orderId) => String(options.database.prepare(`
        SELECT COALESCE((SELECT master.order_no FROM orders master WHERE master.id = o.split_from_order_id), o.order_no) AS order_no
        FROM orders o WHERE o.id = ?
      `).get(orderId)?.order_no ?? ''),
    }),
  });

  const quotationRepository = new QuotationRepository(options.database);
  const salesDocumentRepository = new SalesDocumentRepository(options.database);
  const documentVersionService = new DocumentVersionService(new DocumentVersionRepository(options.database));
  const documentAssetManager = options.fileStore
    ? new DocumentAssetManager(options.fileStore, (productId, relativePath, customerProductId) => {
      // 客户产品行：允许客户产品自己的图片，或其关联系统产品的图片
      if (customerProductId != null) {
        return Boolean(options.database.prepare(
          `SELECT 1 FROM customer_products
            WHERE id = ?
              AND (image_relative_path = ?
                OR (system_product_id IS NOT NULL AND EXISTS (
                  SELECT 1 FROM product_images WHERE product_id = system_product_id AND relative_path = ?)))`,
        ).get(customerProductId, relativePath, relativePath));
      }
      if (productId == null) return false;
      return Boolean(options.database.prepare(
        'SELECT 1 FROM product_images WHERE product_id = ? AND relative_path = ?',
      ).get(productId, relativePath));
    })
    : undefined;
  const assetManager = documentAssetManager && options.fileStore
    ? {
      prepareItemImages: (...args: Parameters<DocumentAssetManager['prepareItemImages']>) => documentAssetManager.prepareItemImages(...args),
      prepareCompanyLogo: (...args: Parameters<DocumentAssetManager['prepareCompanyLogo']>) => documentAssetManager.prepareCompanyLogo(...args),
      commit: (...args: Parameters<DocumentAssetManager['commit']>) => documentAssetManager.commit(...args),
      rollback: (...args: Parameters<DocumentAssetManager['rollback']>) => documentAssetManager.rollback(...args),
      deleteFile: (relativePath: string) => options.fileStore!.deleteFile(relativePath),
    }
    : undefined;
  const quotationService = new QuotationService({
    database: options.database,
    repository: quotationRepository,
    settingsRepository,
    customerRepository,
    customerProductRepository,
    assetManager,
    versions: documentVersionService,
  });
  const salesDocumentService = new SalesDocumentService({
    database: options.database,
    repository: salesDocumentRepository,
    quotationRepository,
    customerRepository,
    customerProductRepository,
    companyRepository,
    settingsRepository,
    assetManager,
    sourceFileReader: options.fileStore,
    receiptFileStore: options.fileStore,
    orderService,
    versions: documentVersionService,
  });

  await registerSettingsRoutes(app, {
    service: new SettingsService(
      settingsRepository,
      options.fileStore,
      () => repositories.listPackagingRowsForPresets(),
      () => repositories.listProductCategoriesWithCounts(),
      () => repositories.listProductOptionRows(),
      (category, items) => { repositories.freezeCategoryAccessoryPrices(category, items); },
    ),
  });
  await registerDocumentCustomerRoutes(app, {
    service: new DocumentCustomerService(options.database),
  });
  await registerQuotationRoutes(app, {
    service: quotationService,
    fileStore: options.fileStore,
    thumbnailService,
    customerProductSyncService: new QuotationCustomerProductSyncService(options.database, {
      quotationRepository,
      customerRepository,
      customerProductRepository,
    }),
    versions: documentVersionService,
    copyQuotationToSales: (quotationId, createdBy) => (
      salesDocumentService.createFromQuotation(quotationId, undefined, createdBy ?? '')
    ),
  });
  await registerSalesDocumentRoutes(app, {
    service: salesDocumentService,
    fileStore: options.fileStore,
    versions: documentVersionService,
  });

  if (options.databasePath && options.dataDirectory && options.backupsDirectory) {
    const backupService = new BackupService({
      database: options.database,
      databasePath: options.databasePath,
      dataDirectory: options.dataDirectory,
      backupsDirectory: options.backupsDirectory,
    });
    // 每日自动备份：启动即补跑当天缺失的备份，之后每天 03:00（本机时间）触发。
    // 目录/保留数等设置持久化在 settings 表，重启后依然生效。
    const autoBackupService = new AutoBackupService({
      database: options.database,
      backupService,
      backupsDirectory: options.backupsDirectory,
      loadSettings: () => settingsRepository.getAutoBackupSettings(),
      saveSettings: (settings) => settingsRepository.saveAutoBackupSettings(settings),
    });
    void autoBackupService.start().catch((error) => {
      app.log.error(error, '自动备份初始化失败');
    });
    app.addHook('onClose', async () => autoBackupService.stop());
    await registerBackupRoutes(app, { service: backupService, backupsDirectory: options.backupsDirectory, autoBackupService });
  }

  if (options.clientDirectory) {
    app.setNotFoundHandler((request, reply) => {
      const pathname = request.url.split('?')[0];
      if (pathname.startsWith('/api/')) {
        return reply.status(404).send({ ok: false, error: { code: 'NOT_FOUND', message: '接口不存在' } });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}

export const buildApp = createApp;
