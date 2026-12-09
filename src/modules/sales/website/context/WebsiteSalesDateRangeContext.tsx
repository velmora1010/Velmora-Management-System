import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { 
  getTodayInBusinessTimezone, 
  shiftDateRange 
} from '../websiteSalesUtils';
import { websiteSalesService } from '../websiteSalesService';
import type { DateRangePreset } from '../components/DateRangePickerModal';

export interface WebsiteSalesDateRangeContextType {
  startDate: string;
  endDate: string;
  preset?: DateRangePreset;
  latestAvailableDate?: string;
  isDateRangeReady: boolean;
  setDateRange: (start: string, end: string, preset?: DateRangePreset) => void;
  resetToToday: () => void;
  resetToLatestSalesDate: () => void;
  shiftRange: (direction: -1 | 1) => void;
}

const WebsiteSalesDateRangeContext = createContext<WebsiteSalesDateRangeContextType | undefined>(undefined);

export const WebsiteSalesDateRangeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const todayStr = getTodayInBusinessTimezone();
  
  const hasExplicitUrlDateParam = (): boolean => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    const qFrom = params.get('from');
    const qTo = params.get('to');
    const qDate = params.get('date');
    return Boolean(
      (qFrom && qTo && qFrom.match(/^\d{4}-\d{2}-\d{2}$/) && qTo.match(/^\d{4}-\d{2}-\d{2}$/)) ||
      (qDate && qDate.match(/^\d{4}-\d{2}-\d{2}$/))
    );
  };

  const [startDate, setStartDate] = useState<string>(todayStr);
  const [endDate, setEndDate] = useState<string>(todayStr);
  const [preset, setPreset] = useState<DateRangePreset | undefined>('today');
  const [latestAvailableDate, setLatestAvailableDate] = useState<string>(todayStr);
  const [isDateRangeReady, setIsDateRangeReady] = useState<boolean>(() => hasExplicitUrlDateParam());
  const hasManualOrUrlSelectionRef = useRef<boolean>(hasExplicitUrlDateParam());

  useEffect(() => {
    let isMounted = true;
    websiteSalesService
      .getLatestSalesDate()
      .then(latestDate => {
        if (!isMounted) return;
        setLatestAvailableDate(latestDate);
        // Do not overwrite explicit URL date params or a user selection made before resolution
        if (!hasManualOrUrlSelectionRef.current && latestDate && latestDate !== todayStr) {
          setStartDate(latestDate);
          setEndDate(latestDate);
          setPreset('custom');
        }
      })
      .finally(() => {
        if (isMounted) {
          setIsDateRangeReady(true);
        }
      });
    return () => { isMounted = false; };
  }, [todayStr]);

  const setDateRange = (start: string, end: string, newPreset?: DateRangePreset) => {
    hasManualOrUrlSelectionRef.current = true;
    setIsDateRangeReady(true);
    setStartDate(start);
    setEndDate(end);
    setPreset(newPreset);
  };

  const resetToToday = () => {
    hasManualOrUrlSelectionRef.current = true;
    setIsDateRangeReady(true);
    setStartDate(todayStr);
    setEndDate(todayStr);
    setPreset('today');
  };

  const resetToLatestSalesDate = () => {
    hasManualOrUrlSelectionRef.current = true;
    setIsDateRangeReady(true);
    if (latestAvailableDate) {
      setStartDate(latestAvailableDate);
      setEndDate(latestAvailableDate);
      setPreset(latestAvailableDate === todayStr ? 'today' : 'custom');
    } else {
      resetToToday();
    }
  };

  const shiftRange = (direction: -1 | 1) => {
    hasManualOrUrlSelectionRef.current = true;
    setIsDateRangeReady(true);
    const { startDate: nextStart, endDate: nextEnd } = shiftDateRange(startDate, endDate, direction);
    setStartDate(nextStart);
    setEndDate(nextEnd);
    setPreset(nextStart === nextEnd && nextStart === todayStr ? 'today' : 'custom');
  };

  return (
    <WebsiteSalesDateRangeContext.Provider
      value={{
        startDate,
        endDate,
        preset,
        latestAvailableDate,
        isDateRangeReady,
        setDateRange,
        resetToToday,
        resetToLatestSalesDate,
        shiftRange
      }}
    >
      {children}
    </WebsiteSalesDateRangeContext.Provider>
  );
};

export const useWebsiteSalesDateRange = (): WebsiteSalesDateRangeContextType => {
  const context = useContext(WebsiteSalesDateRangeContext);
  if (!context) {
    throw new Error('useWebsiteSalesDateRange must be used within a WebsiteSalesDateRangeProvider');
  }
  return context;
};
