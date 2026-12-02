import { memoryOutbox } from '../../src/outbox';
import { storeSuite } from './store-suite';

storeSuite(() => Promise.resolve(memoryOutbox()));
