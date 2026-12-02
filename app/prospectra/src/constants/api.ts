const backendApiPath = {
  verifyDomain: "/api/v1/verify-domain",
  domainStatus: "/api/v1/domain-status",
  verifyEmail: "/api/v1/verify-email",
  emailProviders: "/api/v1/email-providers",
  orgVerificationStatus: "/api/v1/org-verification/status",
  recheckOrgVerificationAsync: "/api/v1/org-verification/recheck-async",
  reputationCheckInitial: "/api/v1/reputation/check-initial",
  reputationQuota: "/api/v1/reputation/quota",
  registerFcmToken: "/api/v1/notifications/fcm-token",
  unregisterFcmToken: "/api/v1/notifications/fcm-token/unregister",
  searchCompany: "/api/v1/search-company",
  writeEmail: "/api/v1/write-email",
  jobWebhookStream: "/api/v1/ws/webhooks",
} as const;

export { backendApiPath };
