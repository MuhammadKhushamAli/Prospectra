import { useCallback, useState } from "react";

export interface UseLoaderResult {
  isLoading: boolean;
  show: () => void;
  hide: () => void;
  setIsLoading: React.Dispatch<React.SetStateAction<boolean>>;
  withLoading: <T>(task: () => Promise<T>) => Promise<T>;
}

/**
 * Lightweight state hook for controlling <PLoader /> around async work.
 */
export function useLoader(initialLoading = false): UseLoaderResult {
  const [isLoading, setIsLoading] = useState(initialLoading);

  const show = useCallback(() => {
    setIsLoading(true);
  }, []);

  const hide = useCallback(() => {
    setIsLoading(false);
  }, []);

  const withLoading = useCallback(async <T,>(task: () => Promise<T>): Promise<T> => {
    setIsLoading(true);
    try {
      return await task();
    } finally {
      setIsLoading(false);
    }
  }, []);

  return {
    isLoading,
    show,
    hide,
    setIsLoading,
    withLoading,
  };
}
