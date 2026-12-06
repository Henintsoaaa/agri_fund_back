import { describe, it, expect } from 'bun:test';
import { AppService } from './app.service';

describe('AppService', () => {
  it('should return the expected hello message', () => {
    const service = new AppService();
    expect(service.getHello()).toBe('Hello World!');
  });
});
