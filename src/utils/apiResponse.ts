export function successResponse<T>(data: T) {
  return { success: true, data } as const;
}

export function errorResponse(code: string, message: string) {
  return { success: false, error: { code, message } } as const;
}
